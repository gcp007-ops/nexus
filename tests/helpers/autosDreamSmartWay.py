"""Processo de qualificação SmartWay para o ensaio integrado Dream e Nexus."""
from datetime import datetime, timedelta, timezone
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import sys
from types import SimpleNamespace

raiz_sw, ambiente, acao = Path(sys.argv[1]), Path(sys.argv[2]), sys.argv[3]
sys.path[:0] = [str(raiz_sw / "Scripts"), str(raiz_sw / "Scripts/tests")]

from autos_worker_steps import step_autos_dream
from test_autos_dream_elegibilidade import caso, pend, espelho, agenda, preparado, banco
from test_autos_preparacao_pendencia import _exclusao
from pytest import MonkeyPatch

config = ambiente / "smartway.json"
os.environ["FF_AUTOS_DREAM_CONFIG"] = str(config)
con = None


def worker(db):
    ctx = SimpleNamespace(db=db, now_iso=lambda: datetime.now(timezone.utc).isoformat())
    return step_autos_dream(ctx)


def status(db):
    return {
        "ocorrencias": [dict(r) for r in db.execute(
            "SELECT chave,hash_material,estado,posicao,id_solicitacao,destino FROM "
            "autos_dream_ocorrencias ORDER BY posicao")],
        "pedidos": [dict(r) for r in db.execute(
            "SELECT id_solicitacao,etapa,estado,id_processo FROM autos_sync_solicitacoes ORDER BY rowid")],
        "agendados": [dict(r) for r in db.execute(
            "SELECT chave_json,geracao FROM autos_esteira_agenda_inbox WHERE origem='derivado' ORDER BY chave_json")],
    }


def seed():
    with MonkeyPatch.context() as mp:
        gerador = banco.__wrapped__(ambiente, mp)
        caminho = next(gerador)
        ger_preparado = preparado.__wrapped__(caminho)
        db = next(ger_preparado)
        db, uid = caso.__wrapped__(pend.__wrapped__(espelho.__wrapped__(agenda.__wrapped__(db))))
        from autos_sync_demanda import solicitar
        solicitar(db, "supervisor", "PRC-B", "pedido-independente")
        for doc, motivo, sha in (
            ("DOC-Y", "native_geometry_callback_unproven", "b"),
            ("DOC-Z", "native_geometry_callback_unproven", "c"),
        ):
            upload = {"state": "confirmed", "sha256": sha * 64, "size": 100,
                "filename": f"{doc}.pdf", "path": f"/Autos/{doc}.pdf", "item_id": f"SP-{doc}"}
            db.execute("""INSERT INTO autos_documentos(id_autos,doc_id,baixado,sharepoint_item_id,extra_json)
                VALUES ('AUT-A',?,1,?,?)""",
                       (doc, f"SP-{doc}", json.dumps({"aquisicao_upload_v1": upload})))
            db.execute("INSERT INTO autos_preparacao_alvos VALUES (?, 'AUT-A', ?, 'confirmado')", (uid, doc))
            _exclusao(db, doc, "measurement_error", "snap-2", motivo)
            db.execute("UPDATE autos_pdf_md_excluidos SET source_sha256=? WHERE source_key=?", (sha * 64, f"sp:rlp:SP-{doc}"))
        db.execute("ALTER TABLE autos_pdf_md_manifest ADD COLUMN confirmed_source_sha256 TEXT")
        db.executescript((raiz_sw / "Scripts/migracoes/2026_12_02_autos_dream_encaminhamentos.sql").read_text())
        db.executescript((raiz_sw / "Scripts/migracoes/2026_12_02_autos_dream_vinculos.sql").read_text())
        db.executescript("""
            CREATE TABLE autos_esteira_agenda_inbox(
                tabela TEXT, chave_json TEXT, origem TEXT, atualizado_em TEXT,
                geracao INT DEFAULT 1,sujo INT DEFAULT 1, PRIMARY KEY(tabela,chave_json)
            );
        """)
        os.environ["FF_AUTOS_DREAM_ADMISSAO"] = "1"
        print(json.dumps({"resultado": worker(db).__dict__, **status(db)}))


def seed_consumo(quantidade, *, apos_recusa=False):
    """Materializa publicações certificadas e pré-imagens explícitas de bancada."""
    from autos_consumo import ensure_schema
    from autos_dream_encaminhamentos import Alvo, Ocorrencia, registrar
    import test_autos_quality_confirmation as qualidade
    CNJ, SOURCE_SHA = qualidade.CNJ, qualidade.SOURCE_SHA
    if apos_recusa:
        md = ambiente / "peca-restaurada.md"
        md.write_text("Texto restaurado para verificação.\n", encoding="utf-8")
        qualidade.MD_SHA = hashlib.sha256(md.read_bytes()).hexdigest()

    banco_consumo = qualidade.published_case(ambiente, aprovados=quantidade)
    banco_consumo.rename(ambiente / "demanda.db")
    agora = datetime.now(timezone.utc).isoformat()
    with sqlite3.connect(ambiente / "demanda.db") as db:
        db.row_factory = sqlite3.Row
        db.executescript("""
            CREATE TABLE autos_sync_solicitacoes (
                id_solicitacao TEXT PRIMARY KEY, id_processo TEXT, etapa TEXT, estado TEXT
            );
            CREATE TABLE autos_ref(id_autos TEXT, cnj TEXT, id_processo TEXT, status TEXT, adapter TEXT);
            CREATE TABLE autos_documentos(id_autos TEXT, doc_id TEXT, baixado INTEGER, sharepoint_item_id TEXT, extra_json TEXT);
            CREATE TABLE configuracoes(chave TEXT PRIMARY KEY, valor TEXT);
            CREATE TABLE autos_esteira_agenda_inbox(
                tabela TEXT, chave_json TEXT, origem TEXT, atualizado_em TEXT,
                geracao INT DEFAULT 1,sujo INT DEFAULT 1, PRIMARY KEY(tabela,chave_json)
            );
        """)
        for migracao in (
            "2026_11_25_autos_manifest_origem_ausente.sql",
            "2026_12_02_autos_dream_encaminhamentos.sql",
            "2026_12_02_autos_dream_vinculos.sql",
        ):
            db.executescript((raiz_sw / "Scripts/migracoes" / migracao).read_text())
        ensure_schema(db)
        if apos_recusa:
            instalar_verificacao(db)
        db.execute("INSERT INTO autos_ref VALUES ('AUT-A',?,'PRC-A','ativo','pje')", (CNJ,))
        db.execute("INSERT INTO autos_sync_solicitacoes VALUES ('controle','PRC-B','preparacao_inventario','solicitado')")
        # Fornecimento explícito de candidatos de retorno para provar o consumidor
        # sem provocar uma admissão por falha de leitor/índice em produção.
        for posicao in range(quantidade):
            condicao = ("texto_vigente", "indice_vigente")[posicao % 2]
            pedido, doc, item = f"P-{posicao}", f"doc-{posicao}", f"item-{posicao}"
            etapa, estado = ("preparacao_aguarda_consumo", "aguardando") if apos_recusa else ("concluido", "concluido")
            db.execute("INSERT INTO autos_sync_solicitacoes VALUES (?, 'PRC-A',?,?)", (pedido, etapa, estado))
            upload = {"state": "confirmed", "sha256": SOURCE_SHA, "size": 100,
                      "filename": f"{doc}.pdf", "path": f"/Autos/{doc}.pdf", "item_id": item}
            db.execute("INSERT INTO autos_documentos VALUES ('AUT-A',?,1,?,?)",
                       (doc, item, json.dumps({"aquisicao_upload_v1": upload})))
            publicacao = db.execute("""
                SELECT confirmed_md_sha256 AS md_sha256,
                       confirmed_route_plan_sha256 AS route_plan_sha256,
                       confirmed_corpus_path_rel AS corpus_path_rel
                FROM autos_pdf_md_manifest WHERE document_id=?
            """, (doc,)).fetchone()
            preimagem = {
                "estado": estado, "captura_id": None, "origens": {doc: item},
                "transferivel": False, "consumo": {doc: dict(publicacao)},
            }
            alvo = Alvo(doc, SOURCE_SHA, "bancada:ocorrencia", "e" * 64)
            motivo = f"bancada:{condicao}"
            if apos_recusa:
                alvo = registrar_negativa_fixture(db, pedido, doc, item, CNJ, SOURCE_SHA, dict(publicacao))
                preimagem.update(etapa=etapa, versoes={doc: SOURCE_SHA})
                motivo = "leitor:md_ausente_no_corpus"
            registrar(db, Ocorrencia(pedido, "PRC-A", "AUT-A", etapa, f"g-{posicao}",
                                     motivo, preimagem, (alvo,), condicao), agora=agora)
        db.commit()
        saida = status(db)
        if apos_recusa:
            saida.update(documento="doc-0", versao=SOURCE_SHA, md_sha256=qualidade.MD_SHA)
        print(json.dumps(saida))


def instalar_verificacao(db):
    db.execute("""CREATE TABLE autos_esteira_lacunas(
        tabela TEXT, ativa INTEGER, razao TEXT, estado_origem TEXT, responsavel TEXT,
        observado_em TEXT, chave_json TEXT
    )""")
    for migracao in ("2027_03_20_autos_retomada_leitor.sql", "2026_12_02_autos_dream_z_verificacoes.sql"):
        db.executescript((raiz_sw / "Scripts/migracoes" / migracao).read_text())


def registrar_negativa_fixture(db, pedido, doc, item, cnj, fonte_sha, material):
    """Pré-condição de bancada. A preparação operacional tem testes próprios no SmartWay."""
    from autos_dream_encaminhamentos import Alvo, _json_bytes
    from autos_preparacao_intake import _preimagem_intencao_cache

    instante = datetime.now(timezone.utc) - timedelta(hours=1)
    identidade = {
        "id_processo": "PRC-A", "id_solicitacao": pedido, "id_autos": "AUT-A", "doc_id": doc,
        "cnj": cnj, "source_key": f"sp:rlp:{item}", "sharepoint_item_id": item,
        "source_sha256": fonte_sha, **material,
    }
    db.execute("""INSERT INTO autos_consumo_retomada_leitor
      (chave_lacuna,versao_ref,identidade_json,geracao_agenda,preimagem_json,reservada_em,iniciada_em,
       reconciliar_apos,finalizada_em,execucao_id,estado,valor,motivo)
      VALUES ('lacuna-bancada',?,?,1,'{}',?,?,?,?,'tentativa-terminal','negativa','ausente','md_ausente_no_corpus')""",
               (material["md_sha256"], json.dumps(identidade), instante.isoformat(), instante.isoformat(),
                (instante + timedelta(seconds=5)).isoformat(), (instante + timedelta(seconds=1)).isoformat()))
    original = db.execute("SELECT * FROM autos_consumo_retomada_leitor").fetchone()
    documento = db.execute("SELECT * FROM autos_documentos WHERE doc_id=?", (doc,)).fetchone()
    material_original = {"recibo": dict(original), "fonte": json.loads(_preimagem_intencao_cache(dict(documento)))}
    digest = hashlib.sha256(_json_bytes(material_original)).hexdigest()
    return Alvo(doc, fonte_sha, "retomada_leitor:" + original["execucao_id"], digest)


def worker_reparo(db):
    """Usa o leitor real do SmartWay com transporte local e contagem de acessos."""
    import autos_consumo
    import autos_service

    arquivo = ambiente / "peca-restaurada.md"
    contador = ambiente / "acessos-leitor.txt"
    antes = [list(r) for r in db.execute(
        "SELECT execucao_id,estado,motivo FROM autos_consumo_retomada_leitor")]

    async def ler_corpus(_db, cnj, nome, *, offset, expected_md_sha256, **_opcoes):
        assert not db.in_transaction
        with contador.open("a", encoding="utf-8") as fluxo:
            fluxo.write("1\n")
        raw = arquivo.read_bytes()
        linha = db.execute("""SELECT source_key,source_sha256,confirmed_route_plan_sha256
          FROM autos_pdf_md_manifest WHERE cnj=? AND confirmed_corpus_path_rel=?""", (cnj, f"{cnj}/{nome}")).fetchone()
        digest = hashlib.sha256(raw).hexdigest()
        if digest != expected_md_sha256:
            return {"status": "defasado", "codigo": "versao_alterada"}
        conteudo = raw.decode("utf-8")
        return {"status": "ok", "texto": conteudo, "md_sha256": digest, "source_sha256": linha[1],
                "source_key": linha[0], "route_plan_sha256": linha[2], "doc": nome,
                "offset": offset, "total_chars": len(conteudo), "next_offset": None}

    with MonkeyPatch.context() as patch:
        patch.setattr(autos_service, "ler_peca_corpus", ler_corpus)
        repo = SimpleNamespace(_conn=db, execute_raw=autos_consumo._config_db(db).execute_raw)
        resultado = worker(repo)
    assert [list(r) for r in db.execute(
        "SELECT execucao_id,estado,motivo FROM autos_consumo_retomada_leitor")] == antes
    print(json.dumps({
        "resultado": resultado.__dict__, **status(db),
        "acessos_leitor": len(contador.read_text().splitlines()) if contador.exists() else 0,
        "verificacoes": [dict(r) for r in db.execute(
            "SELECT operacao,estado,reparo_sha256 FROM autos_dream_verificacoes")],
    }))


def aceitar_consumo(db):
    """Usa verificador e guarda reais com a pré-imagem fornecida pela fixture."""
    import autos_dream_encaminhamentos as dream
    from autos_dream_vigencia import Vigencia
    from autos_dream_worker import carregar_config

    escopo = carregar_config()
    guarda = Vigencia(escopo.vigencia, acoes=("autos_pendencia_publicar", "autos_pendencia_aceitar"))
    for linha in db.execute("SELECT chave,carga FROM autos_dream_ocorrencias ORDER BY posicao").fetchall():
        chave, carga = linha[0], json.loads(linha[1])
        carga.pop("protocolo")
        carga["alvos"] = tuple(dream.Alvo(**a) for a in carga["alvos"])
        proposta = dream.Ocorrencia(**carga)
        revisoes = list(escopo.confianca.raiz.glob(f"{chave}.*.json"))
        assert len(revisoes) == 1
        revisao = int(revisoes[0].name.split(".")[1])
        assert dream.aceitar_recibo(db, chave, revisao, escopo.confianca, guarda,
                                    agora=datetime.now(timezone.utc).isoformat(),
                                    conferir=lambda *_args, **_kw: [proposta]) == "encaminhado"
    print(json.dumps(status(db)))


def observar_consumo(db, doc, etapa, versao, valor):
    from autos_consumo import LinhaManifesto, _gravar, epoca_publicacao

    linha = db.execute("""
        SELECT cnj, source_key, confirmed_md_sha256, confirmed_corpus_path_rel,
               confirmed_source_sha256, confirmed_route_plan_sha256
        FROM autos_pdf_md_manifest WHERE document_id=?
    """, (doc,)).fetchone()
    if versao == "atual":
        material = LinhaManifesto(*linha, leitor=None, indice=None)
        epoca = epoca_publicacao(db, material)
        _gravar(db, material, etapa, valor, None, datetime.now(timezone.utc).isoformat(), 1, epoca=epoca)
    else:
        db.execute("""
            INSERT INTO autos_consumo_observacoes(cnj,source_key,md_sha256,etapa,valor,observado_em)
            VALUES (?,?,?,?,?,?)
        """, (linha["cnj"], linha["source_key"], "f" * 64, etapa, valor,
              datetime.now(timezone.utc).isoformat()))
    db.commit()
    print(json.dumps({"observado": True}))


if acao == "seed":
    seed()
elif acao == "seed-consumo":
    seed_consumo(int(sys.argv[4]))
elif acao == "seed-reparo":
    seed_consumo(1, apos_recusa=True)
else:
    import autos_sync_demanda as demanda
    demanda._supervisor = lambda pessoa: pessoa == "supervisor"
    with sqlite3.connect(ambiente / "demanda.db") as con:
        con.row_factory = sqlite3.Row
        if acao == "worker":
            os.environ.pop("FF_AUTOS_DREAM_ADMISSAO", None)
            print(json.dumps({"resultado": worker(con).__dict__, **status(con)}))
        elif acao == "worker-reparo":
            worker_reparo(con)
        elif acao == "conceder-verificacao":
            from autos_dream_vigencia import atualizar_vigencia

            raiz = ambiente / "vigencia"
            registro = json.loads((raiz / "vigencia.json").read_text())
            anterior = registro["revisao"]
            publica = next(c for c in registro["concessoes"] if c["id"] == "publicar")
            registro["revisao"] += 1
            registro["concessoes"].append({
                **publica, "id": "verificar", "acao": "autos_pendencia_verificar", "hash": "1" * 64,
            })
            print(json.dumps({"atualizada": atualizar_vigencia(raiz, anterior, registro)}))
        elif acao == "aceitar-consumo":
            aceitar_consumo(con)
        elif acao == "observar-consumo":
            observar_consumo(con, *sys.argv[4:])
        elif acao == "manifesto":
            doc, sha = sys.argv[4], sys.argv[5]
            fonte, md, snapshot = f"sp:rlp:SP-{doc}", "d" * 64, "scan-devolucao"
            con.execute("""INSERT INTO autos_pdf_md_manifest(cnj,source_key,document_id,
               sharepoint_item_id,source_sha256,confirmed_source_sha256,confirmed_md_sha256,
               last_snapshot_id,last_seen_at) VALUES ('CNJ-A',?,?,?,?,?,?,?,'2026-12-01')""",
                        (fonte, doc, f"SP-{doc}", sha, sha, md, snapshot))
            prova = hashlib.sha256(json.dumps([fonte, sha, sha, md, snapshot], separators=(",", ":")).encode()).hexdigest()
            print(json.dumps({"documento": doc, "versao": sha, "evidencia_ref": f"manifesto:{fonte}",
                              "evidencia_sha256": prova, "resultado": "corrigido"}))
        elif acao in ("revogar_retomada", "nova_concessao_retomada",
                      "revogar_aceite", "nova_concessao_aceite"):
            from autos_dream_vigencia import atualizar_vigencia
            raiz = ambiente / "vigencia"
            registro = json.loads((raiz / "vigencia.json").read_text())
            revisao = registro["revisao"]
            registro["revisao"] += 1
            efeito = "aceitar" if acao.endswith("_aceite") else "retomar"
            concessao = next(c for c in registro["concessoes"] if c["acao"] == f"autos_pendencia_{efeito}")
            if acao.startswith("revogar_"):
                concessao["revisao"] += 1
                concessao["estado"] = "revogada"
            else:
                registro["concessoes"].append({
                    **concessao, "id": f"{efeito}-nova", "estado": "vigente", "hash": "f" * 64,
                })
            print(json.dumps({"atualizada": atualizar_vigencia(raiz, revisao, registro)}))
        elif acao == "vinculos":
            print(json.dumps([dict(r) for r in con.execute(
                "SELECT revisao,tipo,operacao,publicacao FROM autos_dream_confirmacoes WHERE chave=? ORDER BY revisao",
                (sys.argv[4],)
            )], default=lambda blob: blob.decode("utf-8")))
        elif acao == "status":
            print(json.dumps(status(con)))

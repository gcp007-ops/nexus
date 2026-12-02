"""Processo de qualificação SmartWay para o ensaio integrado Dream e Nexus."""
from datetime import datetime, timezone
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


def seed_consumo(quantidade):
    """Materializa publicações certificadas e pré-imagens explícitas de bancada."""
    from autos_consumo import ensure_schema
    from autos_dream_encaminhamentos import Alvo, Ocorrencia, registrar
    from test_autos_quality_confirmation import CNJ, SOURCE_SHA, published_case

    banco_consumo = published_case(ambiente, aprovados=quantidade)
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
        db.execute("INSERT INTO autos_ref VALUES ('AUT-A',?,'PRC-A','ativo','pje')", (CNJ,))
        db.execute("INSERT INTO autos_sync_solicitacoes VALUES ('controle','PRC-B','preparacao_inventario','solicitado')")
        # Fornecimento explícito de candidatos de retorno para provar o consumidor
        # sem provocar uma admissão por falha de leitor/índice em produção.
        for posicao in range(quantidade):
            condicao = ("texto_vigente", "indice_vigente")[posicao % 2]
            pedido, doc, item = f"P-{posicao}", f"doc-{posicao}", f"item-{posicao}"
            db.execute("INSERT INTO autos_sync_solicitacoes VALUES (?, 'PRC-A','concluido','concluido')", (pedido,))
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
                "estado": "concluido", "captura_id": None, "origens": {doc: item},
                "transferivel": False, "consumo": {doc: dict(publicacao)},
            }
            alvo = Alvo(doc, SOURCE_SHA, "bancada:ocorrencia", "e" * 64)
            registrar(db, Ocorrencia(pedido, "PRC-A", "AUT-A", "concluido", f"g-{posicao}",
                                     f"bancada:{condicao}", preimagem, (alvo,), condicao), agora=agora)
        db.commit()
        print(json.dumps(status(db)))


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
else:
    import autos_sync_demanda as demanda
    demanda._supervisor = lambda pessoa: pessoa == "supervisor"
    with sqlite3.connect(ambiente / "demanda.db") as con:
        con.row_factory = sqlite3.Row
        if acao == "worker":
            os.environ.pop("FF_AUTOS_DREAM_ADMISSAO", None)
            print(json.dumps({"resultado": worker(con).__dict__, **status(con)}))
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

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


if acao == "seed":
    seed()
else:
    import autos_sync_demanda as demanda
    demanda._supervisor = lambda pessoa: pessoa == "supervisor"
    with sqlite3.connect(ambiente / "demanda.db") as con:
        con.row_factory = sqlite3.Row
        if acao == "worker":
            os.environ.pop("FF_AUTOS_DREAM_ADMISSAO", None)
            print(json.dumps({"resultado": worker(con).__dict__, **status(con)}))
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

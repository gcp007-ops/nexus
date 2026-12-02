/** Integra o Motor Dream, a autoridade Nexus real e o worker SmartWay num banco descartável. */
import { execFileSync } from "node:child_process";
import { generateKeyPairSync, createHash, sign } from "node:crypto";
import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { hostname, tmpdir } from "node:os";
import { fixture } from "../helpers/taskAuthorityFixture";
import { TaskAuthorityRuntime } from "../../src/agents/taskManager/authority/TaskAuthorityRuntime";

const sw = process.env.SMARTWAY_AUTOS_TEST_ROOT;
const python = process.env.SMARTWAY_AUTOS_TEST_PYTHON;
const dream = process.env.DREAM_AUTOS_TEST_BUNDLE;
const script = process.env.DREAM_AUTOS_TEST_SW_FIXTURE;
const habilitado = sw && python && dream && script ? it : it.skip;
const escrow = { ambiente: "bancada", autoridade: "a", emissor: "host", projeto: "p" };
const publicar = { id: "publicar", versao: 1, revisao: 1, hash: "a".repeat(64) };
const devolver = { ...publicar, id: "publicar-retorno", hash: "d".repeat(64) };
const destinar = { id: "destinar", versao: 1, revisao: 1, hash: "b".repeat(64) };
const hash = (s: string) => createHash("sha256").update(s).digest("hex");

function provaTitular(decisao:unknown, chave: Parameters<typeof sign>[2]) {
  const bytes=Buffer.from(JSON.stringify(decisao),"utf8");
  const assinatura=sign(null,Buffer.concat([Buffer.from("autos-dream-owner-decision/v1\0"),bytes]),chave);
  return {key_id:"qa-titular",decisao_b64:bytes.toString("base64"),assinatura_b64:assinatura.toString("base64")};
}

interface OcorrenciaBancada {
  chave: string;
  hash_material: string;
  destino: string | null;
  estado: string;
}
interface EstadoSmartWay {
  ocorrencias: OcorrenciaBancada[];
  pedidos: Array<{ etapa: string; id_processo: string }>;
  agendados: Array<{ chave_json: string; geracao: number }>;
  resultado?: { status: string; detalhes: Record<string, unknown> };
}

habilitado("recupera destino após perda de projeção, drena duas páginas e retoma só a peça provada", async () => {
  const d = require(dream!);
  const raiz = await mkdtemp(join(tmpdir(), "autos-dream-ciclo-"));
  const f = await fixture();
  const autoridade = new TaskAuthorityRuntime(f.storage);
  let desinstalar: (() => void) | undefined;
  try {
    const vigencia = join(raiz, "vigencia");
    const publicacoes = join(raiz, "publicados");
    const coleta = join(raiz, "coleta");
    const desfechos = join(raiz, "desfechos");
    await Promise.all([vigencia, publicacoes, coleta, desfechos].map(path => mkdir(path, { mode: 0o700 })));
    await writeFile(join(vigencia, ".autos-vigencia.lock"), "");
    await writeFile(join(coleta, "coleta.lock"), "");
    const chaves = generateKeyPairSync("ed25519");
    const raw = chaves.publicKey.export({ format: "der", type: "spki" }).subarray(-32);
    await writeFile(join(raiz, "smartway.json"), JSON.stringify({
      habilitado: true, ...escrow, publicacoes, vigencia, chaves: { prova: raw.toString("base64") },
      limites: { ocorrencias: 20, publicacoes: 20, arquivos: 200, segundos: 2 },
    }), { mode: 0o600 });
    function executar<T = EstadoSmartWay>(acao: string, ...args: string[]): T {
      const saída = execFileSync(python!, [script!, sw!, raiz, acao, ...args], {
        encoding: "utf8", timeout: 5000, env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
      });
      return JSON.parse(saída.trim().split("\n").at(-1)!);
    }
    const entrada = executar("seed");
    expect(entrada.ocorrencias.map(item => item.estado)).toEqual(["publicado", "publicado"]);
    const ocorrencias = entrada.ocorrencias.map(o => o.chave);
    const grants = [
      { ...publicar, acao: "autos_pendencia_publicar" },
      { ...devolver, acao: "autos_pendencia_publicar" },
      { ...destinar, acao: "autos_pendencia_destinar" },
      { ...publicar, id: "aceitar", acao: "autos_pendencia_aceitar" },
      { ...publicar, id: "retomar", acao: "autos_pendencia_retomar" },
    ].map(c => ({ ...escrow, ...c, estado: "vigente", ocorrencias, vence_em: "2039-01-01T00:00:00.000Z" }));
    await writeFile(join(vigencia, "vigencia.json"), JSON.stringify({
      protocolo: "autos-dream-vigencia/v1", revisao: 1, concessoes: grants,
    }), { mode: 0o600 });
    await f.admit();
    await f.runtime.close();
    let porta: Parameters<NonNullable<typeof f.config.bindHost>>[0] | undefined;
    const chavesTitular = generateKeyPairSync("ed25519");
    const verificarDecisao = d.criarVerificadorDecisaoAutos({
      titular:{autor:"titular-bancada",chaveId:"qa-titular",chave:chavesTitular.publicKey},
      escopo:{vault_scope:"v",authority_id:"a",project_id:"p",issuer_id:"host"},
    });
    const configuracao: typeof f.config = {
      ...f.config, bindHost: p => { porta = p; }, autosOwnerDecisionVerifier: verificarDecisao,
      autosDestinationValidator: async cmd => {
        if (cmd.issuer_id !== escrow.emissor || cmd.project_id !== escrow.projeto ||
            !entrada.ocorrencias.some(item => item.chave === cmd.occurrence_key &&
              (item.hash_material === cmd.material_hash || (cmd.protocol === "autos-dream-owner-decision/v1" &&
                cmd.author_id === "titular-bancada")))) return null;
        const c = cmd.capability_ref as {id: string; version: number; revision: number; hash: string};
        return d.adquirirVigenciaAutos(vigencia, {
          ...escrow, ocorrencia: cmd.occurrence_key,
          concessao: { id: c.id, versao: c.version, revisao: c.revision, hash: c.hash },
        }, ["autos_pendencia_destinar"], python);
      },
    };
    await autoridade.configure(configuracao);
    let chamadasDestinar = 0;
    const portaComFalha = {
      query: (cmd: unknown) => porta!.query(cmd),
      readAutosDreamApprovedLinks: (cmd: unknown) => porta!.readAutosDreamApprovedLinks(cmd),
      ensureAutosDreamDestination: async (cmd: unknown) => {
        chamadasDestinar += 1;
        const registrado = await porta!.ensureAutosDreamDestination(cmd);
        if (chamadasDestinar === 1) throw Error("resposta perdida");
        return registrado;
      },
    };
    const portaAutos = d.criarAutoridadeAutos({ habilitado: true, port: portaComFalha, qualificado: async () => true });
    const leitor = d.criarLeitorAutos({ python, db: join(raiz, "demanda.db"), timeoutSeconds: 3,
      script: join(sw!, "Scripts/maintenance/listar_autos_dream_encaminhamentos.py"), maxOutputBytes: 65536 });
    const armazem = { raiz: desfechos, uidExecutor: process.geteuid!() };
    const fonteDesfecho = d.criarFonteDesfechoManifesto({
      ...armazem, lerProvas: (chave: string) => leitor({ processos: ["PRC-A"], limite: 1, chave, provasManifesto: true }),
    });
    const comandos = new Map<string, { operation_id: string }>();
    const signatario = d.criarSignatarioAutos({
      ambiente: escrow.ambiente, concessao: publicar, concessaoDevolucao: devolver,
      responsavel: "Dream", proximaAcao: "Conferir manifesto",
      fonteDesfecho,
      ler: portaAutos.reconciliar, lerVinculos: portaAutos.lerVinculos,
      vigencia: (dados: unknown, efeito: () => Promise<void>) =>
        d.comVigenciaAutos(vigencia, dados, ["autos_pendencia_publicar"], efeito, python),
      escrever: (envelope: unknown, assegurarAtivo?: () => void) => d.publicarBancada({
        raiz: publicacoes, keyId: "prova", privateKey: chaves.privateKey, envelope, modo: 0o640, assegurarAtivo,
      }),
    });
    desinstalar = await d.instalarHostAutos({
      hostId: hostname().toLowerCase(), habilitado: true, qualificado: async () => true,
      processos: ["PRC-A"], limite: 1, maxPaginas: 1,
      comEstado: (fn: unknown) => d.comEstadoAutos({ dir: coleta, python }, fn),
      listar: leitor, consultar: (chave: string, processos: string[]) => leitor({ processos, limite: 1, chave }),
      lerEstadoVinculo: (chave:string, processos:string[]) => leitor({ processos, limite:1, chave, estadoVinculo:true }),
      propor: async (item: { chave: string; hash_material: string }, operationId: string) => {
        const comando = {
          protocol: "autos-dream-destination/v1", vault_scope: "v", authority_id: "a", project_id: "p",
          issuer_id: "host", operation_id: operationId,
          expected_revision: (await f.repository.getState("p"))!.revision,
          occurrence_key: item.chave, proposal_hash: hash("plano:" + item.chave), material_hash: item.hash_material,
          capability_ref: { id: destinar.id, version: destinar.versao, revision: destinar.revisao, hash: destinar.hash },
          destination: { type: item.chave === entrada.ocorrencias[0].chave ? "owner_decision" : "task",
            title: "Examinar " + item.chave, description: "Conferir manifesto" },
        };
        comandos.set(item.chave, comando);
        return comando;
      },
      autoridade: portaAutos, signatario,
    });
    const original = f.repository.apply.bind(f.repository);
    let perder = true;
    jest.spyOn(f.repository, "apply").mockImplementation(async event => {
      if (perder && event.receipt.result && "kind" in event.receipt.result &&
          event.receipt.result.kind === "ensureAutosDreamDestination") {
        perder = false;
        throw Error("projeção perdida");
      }
      return original(event);
    });
    const servico = d.CATALOGO_PADRAO.find((s: { id: string }) => s.id === "dream-autos-coleta");
    const criarMotor = () => new d.Motor({
      catalogo: () => [{ ...servico, horarios: ["10:00", "10:05"] }],
      settings: () => d.SETTINGS_PADRAO, estado: { historico: {}, ultimoAlerta: {} }, executor: {},
      vaultRoot: raiz, salvar: async () => {}, log: () => {}, esperar: async () => {}, autosColeta: { executar: (slot: string) => {
        const host = d.obterColetaAutos();
        if (!host) throw Error("Coleta Autos sem host qualificado");
        return host.executar(slot);
      } },
    });
    const rodada1 = await criarMotor().tique(new Date(2026, 11, 2, 10, 0));
    expect(await readdir(publicacoes)).toEqual([]);
    expect(executar("worker").pedidos[0].etapa).toBe("preparacao_aguarda_fonte");
    const rodada2 = await criarMotor().tique(new Date(2026, 11, 2, 10, 5));
    expect(rodada1[0].motivo).toContain("1 vistas");
    expect(rodada2[0].motivo).toContain("1 reconciliadas");
    const recibos = (await readdir(publicacoes)).filter(name => name.endsWith(".json"));
    expect(recibos).toHaveLength(2);
    for (const nome of recibos) expect((await stat(join(publicacoes, nome))).mode & 0o777).toBe(0o640);
    expect(await f.cache.query("SELECT id FROM tasks WHERE title LIKE 'Examinar %'")).toHaveLength(2);
    expect(chamadasDestinar).toBe(2);
    const encaminhados = executar("worker");
    expect(encaminhados.ocorrencias.map(item => item.estado)).toEqual(["encaminhado", "encaminhado"]);
    expect(encaminhados.pedidos[0].etapa).toBe("aguardando_dream");
    const o = encaminhados.ocorrencias[0];
    const c = comandos.get(o.chave)! as { operation_id: string; proposal_hash: string };
    const estadoAnterior = executar("status");
    const historicoOriginal = executar<Array<{tipo:string;publicacao:string}>>("vinculos",o.chave);
    expect(historicoOriginal.map(r => r.tipo)).toEqual(["recibo"]);
    const decision = {
      protocol:"autos-dream-owner-decision/v1", vault_scope:"v", authority_id:"a", project_id:"p",
      issuer_id:"host", occurrence_key:o.chave, proposal_hash:c.proposal_hash,
      operation_id:hash(["autos-dream/v1","decidir",o.chave,"1"].join("\0")),
      expected_revision:(await f.repository.getState("p"))!.revision, decision_revision:1,
      decision_id:"aprovar-iniciativa", author_id:"titular-bancada", reason:"Causa estrutural",
      outcome:"approved", initiative_project_id:"q",
      capability_ref:{id:destinar.id,version:destinar.versao,revision:destinar.revisao,hash:destinar.hash},
    };
    await expect(porta!.recordAutosDreamOwnerDecision(decision)).rejects.toThrow();
    await expect(porta!.recordAutosDreamOwnerDecision(provaTitular(decision,chaves.privateKey))).rejects.toThrow();
    await expect(porta!.recordAutosDreamOwnerDecision(provaTitular({...decision,author_id:"outro"},chavesTitular.privateKey)))
      .rejects.toThrow();
    expect((await f.repository.getState("p"))!.revision).toBe(decision.expected_revision);
    await porta!.recordAutosDreamOwnerDecision(provaTitular(decision,chavesTitular.privateKey));
    await criarMotor().tique(new Date(2026,11,2,10,0));
    await criarMotor().tique(new Date(2026,11,2,10,5));
    expect(executar<{ atualizada: boolean }>("revogar_aceite").atualizada).toBe(true);
    expect(executar("worker").ocorrencias[0].destino).toBe(o.destino);
    expect(executar("vinculos",o.chave)).toEqual(historicoOriginal);
    expect(executar<{ atualizada: boolean }>("nova_concessao_aceite").atualizada).toBe(true);
    const novosVinculos = executar("worker");
    expect(novosVinculos.ocorrencias[0].destino).toBe("q");
    expect(novosVinculos.pedidos).toEqual(estadoAnterior.pedidos);
    expect(novosVinculos.agendados).toEqual(estadoAnterior.agendados);
    expect(chamadasDestinar).toBe(2);
    expect(executar<Array<{tipo:string;publicacao:string}>>("vinculos",o.chave))
      .toEqual([historicoOriginal[0],expect.objectContaining({tipo:"vinculo"})]);
    encaminhados.ocorrencias[0] = novosVinculos.ocorrencias[0];


    const emitirRetorno = async (oc: OcorrenciaBancada, alvo: unknown, revisao: number) => {
      const comando = comandos.get(oc.chave)!;
      const referencia = await d.registrarDesfechoAutos(armazem, {
        occurrence_key: oc.chave, operation_id: comando.operation_id, material_hash: oc.hash_material,
        destination: oc.destino, revision: revisao, confirmed_at: new Date().toISOString(), alvos: [alvo],
      });
      await signatario.devolver(comando, revisao, referencia);
    };
    const alvoY = executar("manifesto", "DOC-Y", "b".repeat(64));
    await emitirRetorno(encaminhados.ocorrencias[0], alvoY, 100);
    expect(executar("worker").agendados).toEqual([{ chave_json: '["AUT-A","DOC-Y"]', geracao: 1 }]);
    expect(executar("worker").agendados).toEqual([{ chave_json: '["AUT-A","DOC-Y"]', geracao: 1 }]);
    expect(executar("status").pedidos[0].etapa).toBe("aguardando_dream");
    expect(executar<{ atualizada: boolean }>("revogar_retomada").atualizada).toBe(true);
    const alvoZ = executar("manifesto", "DOC-Z", "c".repeat(64));
    await emitirRetorno(encaminhados.ocorrencias[0], alvoZ, 101);
    expect(executar("worker").agendados).toHaveLength(1);
    expect(await readFile(join(vigencia, "vigencia.json"), "utf8")).toContain('"estado":"revogada"');
    expect(executar<{ atualizada: boolean }>("nova_concessao_retomada").atualizada).toBe(true);
    expect(executar("worker").agendados).toHaveLength(2);
    const alvoX = executar("manifesto", "DOC-X", "a".repeat(64));
    await emitirRetorno(encaminhados.ocorrencias[1], alvoX, 102);
    const final = executar("worker");
    expect(final.ocorrencias.map(o => o.estado)).toEqual(["finalizado", "finalizado"]);
    expect(final.pedidos[0].etapa).toBe("preparacao_aguarda_fonte");
    expect(final.agendados.map(a => a.geracao)).toEqual([1, 1, 1]);
    expect(final.pedidos.find(p => p.id_processo === "PRC-B")).toEqual(
      entrada.pedidos.find(p => p.id_processo === "PRC-B"),
    );
    await criarMotor().tique(new Date(2026,11,2,10,0));
    expect(JSON.parse(await readFile(join(coleta,"estado.json"),"utf8")).decisoes[o.chave]).toBeUndefined();
    desinstalar!();
    expect(d.obterColetaAutos()).toBeNull();
    await criarMotor().tique(new Date(2026, 11, 2, 10, 0));
    expect(chamadasDestinar).toBe(2);
    expect(executar("status").ocorrencias).toEqual(final.ocorrencias);
  } finally {
    desinstalar?.();
    await autoridade.close();
    await f.cleanup();
    await rm(raiz, { recursive: true, force: true });
  }
}, 30000);

habilitado("Dream lê a última decisão diretamente do diário de autoridade do Nexus", async () => {
  const d = require(dream!);
  const f = await fixture();
  const autoridade = new TaskAuthorityRuntime(f.storage);
  try {
    await f.admit();
    await f.runtime.close();
    let porta: Parameters<NonNullable<typeof f.config.bindHost>>[0] | undefined;
    const chavesTitular = generateKeyPairSync("ed25519");
    const verificarDecisao = d.criarVerificadorDecisaoAutos({
      titular:{autor:"titular-bancada",chaveId:"qa-titular",chave:chavesTitular.publicKey},
      escopo:{vault_scope:"v",authority_id:"a",project_id:"p",issuer_id:"host"},
    });
    await autoridade.configure({
      ...f.config, bindHost: p => { porta = p; }, autosOwnerDecisionVerifier: verificarDecisao,
      autosDestinationValidator: async cmd => cmd.issuer_id === "host" ? () => {} : null,
    });
    const c = {
      protocol: "autos-dream-destination/v1",
      vault_scope: "v", authority_id: "a", project_id: "p", issuer_id: "host",
      occurrence_key: hash("qualificação da decisão"), operation_id: "",
      proposal_hash: hash("parecer de bancada"), material_hash: hash("ocorrência de bancada"),
      expected_revision: (await f.repository.getState("p"))!.revision,
      capability_ref: { id: "local", version: 1, revision: 1, hash: hash("concessão de bancada") },
      destination: { type: "owner_decision", title: "Decisão de bancada", description: "Parecer de bancada" },
    };
    c.operation_id = hash(["autos-dream/v1", "destinar", c.occurrence_key].join("\0"));
    const dreamAuthority = d.criarAutoridadeAutos({
      habilitado: true, port: porta, qualificado: async () => true,
    });
    await dreamAuthority.destinar(c);
    await expect(dreamAuthority.lerDecisao(c)).resolves.toBeNull();
    const decisao = await porta!.recordAutosDreamOwnerDecision(provaTitular({
      protocol: "autos-dream-owner-decision/v1",
      vault_scope: c.vault_scope, authority_id: c.authority_id, project_id: c.project_id, issuer_id: "host",
      occurrence_key: c.occurrence_key, proposal_hash: c.proposal_hash,
      operation_id: hash(["autos-dream/v1", "decidir", c.occurrence_key, "1"].join("\0")),
      expected_revision: (await f.repository.getState("p"))!.revision, decision_revision: 1,
      decision_id: "decisao-bancada-1", author_id: "titular-bancada", reason: "Aguarda revisão do escopo",
      outcome: "deferred", initiative_project_id: null, capability_ref: c.capability_ref,
    },chavesTitular.privateKey));
    await expect(dreamAuthority.lerDecisao(c)).resolves.toEqual(decisao);
    await expect(dreamAuthority.lerDecisao({ ...c, material_hash: hash("material divergente") })).rejects.toThrow();
  } finally {
    await autoridade.close();
    await f.cleanup();
  }
}, 30000);

habilitado("drena duas páginas pela agenda instalada e retoma leitor e índice pela prova vigente", async () => {
  const d = require(dream!);
  const raiz = await mkdtemp(join(tmpdir(), "autos-dream-consumo-"));
  const f = await fixture();
  const autoridade = new TaskAuthorityRuntime(f.storage);
  let encerrarAgenda: (() => Promise<void>) | undefined;
  try {
    const vigencia = join(raiz, "vigencia");
    const publicacoes = join(raiz, "publicados");
    const desfechos = join(raiz, "desfechos");
    const coleta = join(raiz, "coleta");
    await Promise.all([vigencia,publicacoes,desfechos,coleta].map(dir => mkdir(dir,{mode:0o700})));
    await writeFile(join(vigencia,".autos-vigencia.lock"),"");
    await writeFile(join(coleta,"coleta.lock"),"");
    const chaves = generateKeyPairSync("ed25519");
    const publica = chaves.publicKey.export({format:"der",type:"spki"}).subarray(-32);
    await writeFile(join(raiz,"smartway.json"), JSON.stringify({
      habilitado:true, ...escrow, vigencia, publicacoes, chaves:{prova:publica.toString("base64")},
      limites:{ocorrencias:20,publicacoes:20,arquivos:200,segundos:2},
    }));
    function executar<T=EstadoSmartWay>(acao:string,...args:string[]):T {
      const saida=execFileSync(python!,[script!,sw!,raiz,acao,...args],{
        encoding:"utf8",timeout:8000,env:{...process.env,PYTHONDONTWRITEBYTECODE:"1"},
      });
      return JSON.parse(saida.trim().split("\n").at(-1)!);
    }
    const total=9;
    const entrada=executar("seed-consumo",String(total));
    const occurrences=entrada.ocorrencias.map(o=>o.chave);
    expect(occurrences).toHaveLength(total);
    const grants=[
      {...publicar,acao:"autos_pendencia_publicar"},
      {...devolver,acao:"autos_pendencia_publicar"},
      {...destinar,acao:"autos_pendencia_destinar"},
      {...publicar,id:"aceitar",acao:"autos_pendencia_aceitar"},
      {...publicar,id:"retomar",acao:"autos_pendencia_retomar"},
    ].map(c=>({...escrow,...c,estado:"vigente",ocorrencias:occurrences,vence_em:"2039-01-01T00:00:00.000Z"}));
    await writeFile(join(vigencia,"vigencia.json"), JSON.stringify({
      protocolo:"autos-dream-vigencia/v1",revisao:1,concessoes:grants,
    }));
    await f.admit();
    await f.runtime.close();
    let porta:Parameters<NonNullable<typeof f.config.bindHost>>[0] | undefined;
    await autoridade.configure({
      ...f.config,bindHost:p=>{porta=p;},
      autosDestinationValidator:async cmd => {
        if (!occurrences.includes(String(cmd.occurrence_key))) return null;
        const c = cmd.capability_ref as {id:string;version:number;revision:number;hash:string};
        return d.adquirirVigenciaAutos(vigencia,{...escrow,ocorrencia:cmd.occurrence_key,
          concessao:{id:c.id,versao:c.version,revisao:c.revision,hash:c.hash}},
          ["autos_pendencia_destinar"],python);
      },
    });
    const cliente=d.criarAutoridadeAutos({habilitado:true,port:porta,qualificado:async()=>true});
    const optionsLeitor={python,db:join(raiz,"demanda.db"),timeoutSeconds:4,
      script:join(sw!,"Scripts/maintenance/listar_autos_dream_encaminhamentos.py"),maxOutputBytes:65536};
    const leitor=d.criarLeitorAutos(optionsLeitor);
    const lerProvas=(chave:string)=>leitor({chave,processos:["PRC-A"],limite:1,provasManifesto:true});
    const armazem={raiz:desfechos,uidExecutor:process.geteuid!()};
    const signatario=d.criarSignatarioAutos({
      ambiente:escrow.ambiente,concessao:publicar,concessaoDevolucao:devolver,responsavel:"Dream",
      proximaAcao:"Conferir consumo",ler:cliente.reconciliar,
      fonteDesfecho:d.criarFonteDesfechoManifesto({...armazem,lerProvas}),
      vigencia:(dados:unknown,efeito:()=>Promise<void>)=>d.comVigenciaAutos(vigencia,dados,["autos_pendencia_publicar"],efeito,python),
      escrever:(envelope:unknown,assegurarAtivo?:()=>void)=>d.publicarBancada({
        raiz:publicacoes,keyId:"prova",privateKey:chaves.privateKey,envelope,modo:0o640,assegurarAtivo,
      }),
    });
    const propor=async(o:OcorrenciaBancada,operationId:string)=>({
        protocol:"autos-dream-destination/v1",vault_scope:"v",authority_id:"a",project_id:"p",issuer_id:"host",
        operation_id:operationId,occurrence_key:o.chave,
        expected_revision:(await f.repository.getState("p"))!.revision,
        proposal_hash:hash("retomar:"+o.chave),material_hash:o.hash_material,
        capability_ref:{id:destinar.id,version:destinar.versao,revision:destinar.revisao,hash:destinar.hash},
        destination:{type:"task",title:"Conferir consumo "+o.chave,description:"Acompanhar a prova da etapa"},
    });
    const comandos=new Map<string,Awaited<ReturnType<typeof propor>>>();
    const hostId=hostname().toLowerCase();
    const modulo=d.createNexusIntegrationModule({
      createRuntime:()=>({start:()=>{},stop:()=>{}}),
      provisionarAutos:()=>({
        hostId,qualificado:async(candidato:string)=>candidato===hostId,
        processos:["PRC-A"],limite:5,maxPaginas:1,leitor:optionsLeitor,
        estado:{dir:coleta,python},portaAutoridade:porta,signatario,
        propor:async(o:OcorrenciaBancada,id:string)=>{
          const c=await propor(o,id);
          comandos.set(o.chave,c);
          return c;
        },
      }),
    });
    type Rodada={slot:string;resultado:string;motivo:string;evidencia?:string};
    const machineState:{cicloAgenda?:{historico:Record<string,Rodada>}}={};
    const agora=Date.now.bind(Date);
    const medidas: Array<Rodada & {milissegundos:number}>=[];
    let inicio=agora();
    let aoConcluir:((r:Rodada)=>void)|undefined;
    const cleanups:Array<()=>void>=[];
    const ctx={
      app:{workspace:{}},vaultRoot:raiz,machineState,
      sharedSettings:{cicloAgenda:{agendadorLigado:true,
        horarios:Object.fromEntries(d.CATALOGO_PADRAO.filter((s:{id:string})=>s.id!=="dream-autos-coleta")
          .map((s:{id:string})=>[s.id,[]]))}},
      isServer:()=>true,isThinkBoxServerAuthorized:()=>true,
      getManifestEntry:()=>null,registerView:()=>{},registerCommand:()=>{},notice:()=>{},
      registerCleanup:(f:()=>void)=>{cleanups.push(f);},
      saveMachineStateStrict:async()=>{
        const r=machineState.cicloAgenda?.historico["dream-autos-coleta"];
        if(r && r.resultado!=="disparado"){
          medidas.push({...r,milissegundos:agora()-inicio});
          aoConcluir?.(r);
        }
      },
    };
    encerrarAgenda=async()=>{
      await d.cicloAgendaModule.deactivate();
      await modulo.deactivate();
      for(const cleanup of cleanups.splice(0)) cleanup();
      jest.useRealTimers();
    };
    jest.useFakeTimers({doNotFake:["nextTick","setImmediate","setTimeout","clearTimeout","performance"]});
    const iniciarAgenda=async()=>{
      await modulo.activate(ctx);
      await d.cicloAgendaModule.activate(ctx);
      const limite=agora()+3000;
      while(!d.obterColetaAutos()){
        if(agora()>=limite) throw Error("A porta qualificada de Autos não foi instalada");
        await new Promise(resolve=>setTimeout(resolve,10));
      }
    };
    jest.setSystemTime(new Date(2026,11,2,10,4));
    await iniciarAgenda();
    const tique=async(minutos:number)=>{
      inicio=agora();
      let timeout: ReturnType<typeof setTimeout> | undefined;
      try {
        const concluido=new Promise<Rodada>((resolve,reject)=>{
          aoConcluir=resolve;
          timeout=setTimeout(()=>reject(Error("A agenda não registrou o fim da rodada")),15000);
        });
        const [,r]=await Promise.all([jest.advanceTimersByTimeAsync(minutos*60_000),concluido]);
        expect(r.resultado).toBe("provado");
        expect(JSON.parse(r.evidencia!)).toMatchObject({
          protocolo:"autos-dream-rodada/v1",hostId,slot:r.slot,intervaloMs:300_000,
        });
        return r;
      } finally {
        if(timeout) clearTimeout(timeout);
        aoConcluir=undefined;
      }
    };
    expect((await tique(1)).motivo).toContain("5 vistas");
    expect(comandos.size).toBe(5);
    expect(executar("status").ocorrencias.every(o=>o.estado==="publicado")).toBe(true);
    await d.cicloAgendaModule.deactivate();
    await modulo.deactivate();
    jest.setSystemTime(new Date(2026,11,2,10,14)); // A rodada das 10h10 foi perdida.
    await iniciarAgenda();
    expect((await tique(1)).motivo).toContain("4 vistas");
    expect(comandos.size).toBe(total);
    expect(await f.cache.query("SELECT id FROM tasks WHERE title LIKE 'Conferir consumo %'")).toHaveLength(total);
    await encerrarAgenda();
    encerrarAgenda=undefined;
    expect(d.obterColetaAutos()).toBeNull();
    const inicioAceite=agora();
    const aceitos=executar("aceitar-consumo").ocorrencias;
    const aceiteMillis=agora()-inicioAceite;
    expect(aceitos.every(o=>o.estado==="encaminhado")).toBe(true);
    const observar=(doc:string,etapa:string,versao:string,valor="confirmado")=>
      executar("observar-consumo",doc,etapa,versao,valor);
    const consumir=async (pos:number, etapa:string, revisao:number) => {
      const o=aceitos[pos],c=comandos.get(o.chave)!;
      const {alvos}=await lerProvas(o.chave);
      expect(alvos).toEqual([expect.objectContaining({documento:"doc-"+pos,
        evidencia_ref:expect.stringMatching(new RegExp("^"+etapa+":"))})]);
      const ref=await d.registrarDesfechoAutos(armazem,{
        occurrence_key:o.chave,operation_id:c.operation_id,material_hash:o.hash_material,
        destination:o.destino,revision:revisao,confirmed_at:new Date().toISOString(),alvos,
      });
      await signatario.devolver(c,revisao,ref);
    };

    observar("doc-0","leitor","antiga");
    observar("doc-1","leitor","atual");
    observar("doc-1","indice","antiga");
    expect((await lerProvas(aceitos[0].chave)).alvos).toEqual([]);
    expect((await lerProvas(aceitos[1].chave)).alvos).toEqual([]);
    observar("doc-0","leitor","atual");
    const inicioRetorno=agora();
    await consumir(0,"leitor",100);
    observar("doc-0","leitor","atual");
    expect(executar("worker").ocorrencias.slice(0,2).map(o=>o.estado)).toEqual(["finalizado","encaminhado"]);

    observar("doc-1","indice","atual");
    await consumir(1,"indice",101);
    observar("doc-1","indice","atual","defasado");
    const interrompido=executar("worker");
    expect(interrompido.ocorrencias.slice(0,2).map(o=>o.estado)).toEqual(["finalizado","encaminhado"]);
    expect(interrompido.agendados).toHaveLength(1);
    observar("doc-1","indice","atual");
    // Após a defasagem, a confirmação inicia outro episódio e exige nova devolutiva.
    await consumir(1,"indice",102);
    for(let i=2;i<total;i++){
      const etapa=i%2===0?"leitor":"indice";
      observar("doc-"+i,etapa,"atual");
      await consumir(i,etapa,102+i);
    }
    const resultado=executar("worker");
    expect(resultado.ocorrencias.every(o=>o.estado==="finalizado")).toBe(true);
    expect(resultado.agendados.map(a=>[a.chave_json,a.geracao]))
      .toEqual(Array.from({length:total},(_,i)=>[JSON.stringify(["AUT-A","doc-"+i]),1]));
    expect(executar("worker").agendados).toEqual(resultado.agendados);
    expect(resultado.pedidos.find(p=>p.id_processo==="PRC-B")).toEqual(
      entrada.pedidos.find(p=>p.id_processo==="PRC-B"));
    console.info("AUTOS_DREAM_CADENCIA",JSON.stringify({
      ocorrencias:total,limitePagina:5,maxPaginas:1,medidas,aceiteMillis,retornoMillis:agora()-inicioRetorno,
    }));
  } finally {
    await encerrarAgenda?.();
    await autoridade.close();
    await f.cleanup();
    await rm(raiz,{recursive:true,force:true});
  }
},90000);

habilitado("verifica o reparo autenticado uma vez e libera o alvo apenas com a devolutiva", async () => {
  const d = require(dream!);
  const raiz = await mkdtemp(join(tmpdir(), "autos-dream-pos-reparo-"));
  const f = await fixture();
  const autoridade = new TaskAuthorityRuntime(f.storage);
  try {
    const vigencia = join(raiz, "vigencia");
    const publicacoes = join(raiz, "publicados");
    const reparos = join(raiz, "reparos");
    const desfechos = join(raiz, "desfechos");
    await Promise.all([vigencia, publicacoes, reparos, desfechos].map(dir => mkdir(dir, { mode: 0o700 })));
    await writeFile(join(vigencia, ".autos-vigencia.lock"), "");
    const chaves = generateKeyPairSync("ed25519");
    const publica = chaves.publicKey.export({ format: "der", type: "spki" }).subarray(-32);
    await writeFile(join(raiz, "smartway.json"), JSON.stringify({
      habilitado: true, ...escrow, vigencia, publicacoes,
      chaves: { prova: publica.toString("base64") },
      limites: { ocorrencias: 20, publicacoes: 20, arquivos: 100, segundos: 3 },
    }));
    function executar<T = EstadoSmartWay>(acao: string, ...args: string[]): T {
      const saida = execFileSync(python!, [script!, sw!, raiz, acao, ...args], {
        encoding: "utf8", timeout: 8000, env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
      });
      return JSON.parse(saida.trim().split("\n").at(-1)!);
    }
    const seed = executar<EstadoSmartWay & { documento: string; versao: string; md_sha256: string }>("seed-reparo");
    expect(seed.ocorrencias).toHaveLength(1);
    const [ocorrencia] = seed.ocorrencias;
    const concessoes = [
      { ...publicar, acao: "autos_pendencia_publicar" },
      { ...devolver, acao: "autos_pendencia_publicar" },
      { ...destinar, acao: "autos_pendencia_destinar" },
      { ...publicar, id: "aceitar", acao: "autos_pendencia_aceitar" },
      { ...publicar, id: "retomar", acao: "autos_pendencia_retomar" },
    ].map(c => ({
      ...escrow, ...c, estado: "vigente", ocorrencias: [ocorrencia.chave], vence_em: "2039-01-01T00:00:00.000Z",
    }));
    await writeFile(join(vigencia, "vigencia.json"), JSON.stringify({
      protocolo: "autos-dream-vigencia/v1", revisao: 1, concessoes,
    }));
    await f.admit();
    await f.runtime.close();
    let porta: Parameters<NonNullable<typeof f.config.bindHost>>[0] | undefined;
    await autoridade.configure({
      ...f.config,
      bindHost: p => { porta = p; },
      autosDestinationValidator: async cmd => {
        if (cmd.occurrence_key !== ocorrencia.chave || cmd.material_hash !== ocorrencia.hash_material) return null;
        const c = cmd.capability_ref as { id: string; version: number; revision: number; hash: string };
        return d.adquirirVigenciaAutos(vigencia, {
          ...escrow, ocorrencia: cmd.occurrence_key,
          concessao: { id: c.id, versao: c.version, revisao: c.revision, hash: c.hash },
        }, ["autos_pendencia_destinar"], python);
      },
    });
    const cliente = d.criarAutoridadeAutos({ habilitado: true, port: porta, qualificado: async () => true });
    const ler = d.criarLeitorAutos({
      python, db: join(raiz, "demanda.db"), timeoutSeconds: 4, maxOutputBytes: 65_536,
      script: join(sw!, "Scripts/maintenance/listar_autos_dream_encaminhamentos.py"),
    });
    const lerProvas = () => ler({ chave: ocorrencia.chave, processos: ["PRC-A"], limite: 1, provasManifesto: true });
    const armazemReparo = { raiz: reparos, uidExecutor: process.geteuid!() };
    const armazemDesfecho = { raiz: desfechos, uidExecutor: process.geteuid!() };
    const signatario = d.criarSignatarioAutos({
      ambiente: escrow.ambiente, concessao: publicar, concessaoDevolucao: devolver,
      responsavel: "Dream", proximaAcao: "Verificar o reparo do texto", ler: cliente.reconciliar,
      fonteDesfecho: d.criarFonteDesfechoManifesto({ ...armazemDesfecho, lerProvas }),
      fonteReparo: d.criarFonteReparoAutos(armazemReparo),
      vigencia: (dados: unknown, efeito: () => Promise<void>) =>
        d.comVigenciaAutos(vigencia, dados, ["autos_pendencia_publicar"], efeito, python),
      escrever: (envelope: unknown, assegurarAtivo?: () => void) => d.publicarBancada({
        raiz: publicacoes, keyId: "prova", privateKey: chaves.privateKey, envelope, modo: 0o640, assegurarAtivo,
      }),
    });
    const comando = {
      protocol: "autos-dream-destination/v1", vault_scope: "v", authority_id: "a",
      project_id: "p", issuer_id: "host", occurrence_key: ocorrencia.chave,
      operation_id: hash(["autos-dream/v1", "destinar", ocorrencia.chave].join("\0")),
      expected_revision: (await f.repository.getState("p"))!.revision,
      proposal_hash: hash("verificar:" + ocorrencia.chave), material_hash: ocorrencia.hash_material,
      capability_ref: { id: destinar.id, version: destinar.versao, revision: destinar.revisao, hash: destinar.hash },
      destination: { type: "task", title: "Verificar texto restaurado", description: "Recibo de reparo por versão" },
    };
    await cliente.destinar(comando);
    await signatario.publicar(comando, ocorrencia.hash_material);
    const [aceita] = executar("aceitar-consumo").ocorrencias;
    expect(aceita.estado).toBe("encaminhado");
    const reparoSha = hash("mesma intervenção");
    const emitirVerificacao = async (revision: number) => {
      const referencia = await d.registrarReparoAutos(armazemReparo, {
        vault_scope: comando.vault_scope, authority_id: comando.authority_id,
        project_id: comando.project_id, issuer_id: comando.issuer_id,
        occurrence_key: comando.occurrence_key, operation_id: comando.operation_id,
        material_hash: comando.material_hash, destination: aceita.destino, revision,
        confirmed_at: new Date().toISOString(), documento: seed.documento, versao: seed.versao,
        md_sha256: seed.md_sha256, intervencao_ref: "reparo:bancada", reparo_sha256: reparoSha,
      });
      const identidadeSignatario = jest.spyOn(process, "geteuid")
        .mockReturnValue(armazemReparo.uidExecutor + 1);
      try {
        await signatario.publicarVerificacao(comando, revision, referencia, () => {});
      } finally {
        identidadeSignatario.mockRestore();
      }
    };
    type EstadoReparo = EstadoSmartWay & {
      acessos_leitor: number;
      verificacoes: Array<{ operacao: string; estado: string; reparo_sha256: string }>;
    };
    await emitirVerificacao(100);
    expect(executar<EstadoReparo>("worker-reparo").acessos_leitor).toBe(0);
    expect((await lerProvas()).alvos).toEqual([]);
    expect(executar<{ atualizada: boolean }>("conceder-verificacao").atualizada).toBe(true);
    const confirmado = executar<EstadoReparo>("worker-reparo");
    expect(confirmado.acessos_leitor).toBe(1);
    expect(confirmado.verificacoes).toEqual([expect.objectContaining({
      estado: "confirmada", reparo_sha256: reparoSha,
    })]);
    expect(confirmado.agendados).toEqual([]);
    await emitirVerificacao(101);
    expect(executar<EstadoReparo>("worker-reparo").acessos_leitor).toBe(1);
    const { alvos } = await lerProvas();
    expect(alvos).toEqual([expect.objectContaining({ documento: seed.documento, evidencia_ref: "leitor:sp:rlp:item-0" })]);
    const referencia = await d.registrarDesfechoAutos(armazemDesfecho, {
      occurrence_key: comando.occurrence_key, operation_id: comando.operation_id,
      material_hash: comando.material_hash, destination: aceita.destino, revision: 102,
      confirmed_at: new Date().toISOString(), alvos,
    });
    await signatario.devolver(comando, 102, referencia);
    const final = executar<EstadoReparo>("worker-reparo");
    expect(final.ocorrencias[0].estado).toBe("finalizado");
    expect(final.agendados).toEqual([{ chave_json: '["AUT-A","doc-0"]', geracao: 1 }]);
    expect(executar<EstadoReparo>("worker-reparo")).toMatchObject({ acessos_leitor: 1, agendados: final.agendados });
    expect(final.pedidos.find(p => p.id_processo === "PRC-B")).toEqual(seed.pedidos.find(p => p.id_processo === "PRC-B"));
  } finally {
    await autoridade.close();
    await f.cleanup();
    await rm(raiz, { recursive: true, force: true });
  }
}, 40_000);

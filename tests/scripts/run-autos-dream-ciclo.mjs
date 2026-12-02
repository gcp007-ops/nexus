// Qualifica os três candidatos com SQLite e diretórios descartáveis.
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { isAbsolute, join, resolve } from "node:path";
import { parseArgs } from "node:util";

const { values } = parseArgs({ options: {
  smartway: { type: "string" }, dream: { type: "string" },
  python: { type: "string" }, "qa-dir": { type: "string" },
} });
const { smartway, dream, python, "qa-dir": qa } = values;
if (![smartway, dream, python, qa].every(value => value && isAbsolute(value))
    || ![smartway, dream, qa].every(path => statSync(path).isDirectory())) {
  throw Error("Informe --smartway --dream --python --qa-dir com caminhos absolutos de bancada.");
}

const nexus = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const temp = mkdtempSync(join(qa, "autos-dream-integracao-"));
try {
  const { buildSync } = createRequire(join(dream, "package.json"))("esbuild");
  const bundle = join(temp, "dream-bancada.cjs");
  buildSync({
    stdin: {
      resolveDir: dream,
      contents: `
export { Motor } from "./src/internal-modules/ciclo-agenda/motor";
export { CATALOGO_PADRAO } from "./src/internal-modules/ciclo-agenda/catalogo";
export { SETTINGS_PADRAO } from "./src/internal-modules/ciclo-agenda/estado";
export { criarAutoridadeAutos } from "./src/nexus-integration/dream-autos-autoridade";
export { instalarHostAutos } from "./src/nexus-integration/dream-autos-host";
export { obterColetaAutos } from "./src/internal-modules/ciclo-agenda/autos-coleta-host";
export { criarLeitorAutos } from "./src/nexus-integration/dream-autos-leitor";
export { comEstadoAutos } from "./src/nexus-integration/dream-autos-estado";
export { adquirirVigenciaAutos, comVigenciaAutos } from "./src/nexus-integration/dream-autos-vigencia";
export { criarFonteDesfechoManifesto, registrarDesfechoAutos } from "./src/nexus-integration/dream-autos-desfecho";
export { criarFonteReparoAutos, registrarReparoAutos } from "./src/nexus-integration/dream-autos-reparo";
export { criarVerificadorDecisaoAutos } from "./src/nexus-integration/dream-autos-decisao-entrada";
export { criarSignatarioAutos } from "./src/nexus-integration/dream-autos-signatario";
export { publicarBancada } from "./src/nexus-integration/dream-autos-publicacao";
export { createNexusIntegrationModule } from "./src/internal-modules/nexus-integration/module";
export { cicloAgendaModule } from "./src/internal-modules/ciclo-agenda/module";
`,
    },
    bundle: true, platform: "node", target: "node22", format: "cjs",
    external: ["obsidian"], outfile: bundle,
  });
  const result = spawnSync(process.execPath, [
    join(nexus, "node_modules/jest/bin/jest.js"), "--runInBand",
    "tests/integration/TaskAuthorityAutosDreamCiclo.test.ts",
  ], {
    cwd: nexus, stdio: "inherit", timeout: 120_000,
    env: { ...process.env, TMPDIR: temp, PYTHONDONTWRITEBYTECODE: "1",
      SMARTWAY_AUTOS_TEST_ROOT: smartway, SMARTWAY_AUTOS_TEST_PYTHON: python,
      DREAM_AUTOS_TEST_BUNDLE: bundle,
      DREAM_AUTOS_TEST_SW_FIXTURE: join(nexus, "tests/helpers/autosDreamSmartWay.py"),
    },
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally { rmSync(temp, { recursive: true, force: true }); }

import { TFile, type App } from 'obsidian';
import { ReadTool } from '../../src/agents/contentManager/tools/read';
import { WriteTool } from '../../src/agents/contentManager/tools/write';
import { MoveTool } from '../../src/agents/storageManager/tools/move';
import { CopyTool } from '../../src/agents/storageManager/tools/copy';
import type { IAgent } from '../../src/agents/interfaces/IAgent';
import type { ITool } from '../../src/agents/interfaces/ITool';
import { ToolBatchExecutionService, type ToolBatchExecutionOptions } from '../../src/agents/toolManager/services/ToolBatchExecutionService';
import { ToolCliNormalizer } from '../../src/agents/toolManager/services/ToolCliNormalizer';
import { ToolOperationService } from '../../src/agents/toolManager/services/ToolOperationService';
import { UseToolTool } from '../../src/agents/toolManager/tools/useTools';
import { MCP_EXECUTOR_SCOPE } from '../../src/types/tools/ToolRuntimeContext';

const sources = ['Persona', 'Regras-Base', 'Kit-Lateral'].map(name =>
  `_Base/Workflows/Advocacia/${name}-Advocacia.md`);
const root = ['Contextos', 'Advocacia', 'Pecas'].join('/');
const target = `${root}/caso.md`;
const context = { sessionId: 'sessao', workspaceId: 'default', memory: 'Teste do gate', goal: 'Validar a regra' };
const readCommand = (path: string) => `content read "${path}" 1`;
const readAll = sources.map(readCommand).join(', ');

function createAgent(name: string, tools: ITool[]): IAgent {
  return { name, getTools: () => tools, getTool: slug => tools.find(tool => tool.slug === slug) } as IAgent;
}

function setup(vaultName = 'ThinkBox') {
  const notes = new Map(sources.map(path => [path, 'primeira linha\nsegunda linha\n']));
  const app = { vault: {
    getName: () => vaultName,
    getAbstractFileByPath: (path: string) => notes.has(path) ? Object.assign(new TFile(), { path }) : null,
    read: async (file: TFile) => notes.get(file.path),
  } } as unknown as App;
  const writer = new WriteTool(app);
  const write = jest.spyOn(writer, 'execute').mockResolvedValue({ success: true });
  const mover = new MoveTool(app);
  const move = jest.spyOn(mover, 'execute').mockResolvedValue({ success: true });
  const copier = new CopyTool(app);
  const copy = jest.spyOn(copier, 'execute').mockResolvedValue({ success: true });
  const registry = new Map([
    ['contentManager', createAgent('contentManager', [new ReadTool(app), writer])],
    ['storageManager', createAgent('storageManager', [mover, copier])],
  ]);
  const operations = new ToolOperationService();
  const operation = jest.spyOn(operations, 'execute');
  const batch = new ToolBatchExecutionService(app, registry, [], operations);
  const normalizer = new ToolCliNormalizer(registry);
  const cli = new UseToolTool(batch, normalizer);
  const run = (
    tool: string,
    request: Parameters<UseToolTool['execute']>[0] = {},
    options?: ToolBatchExecutionOptions
  ) => {
    const params = { ...context, tool, ...request };
    return options ? batch.execute({
      context: normalizer.normalizeContext(params),
      calls: normalizer.normalizeExecutionCalls(params),
    }, options) : cli.execute(params);
  };
  return { notes, operation, run, write, move, copy };
}

describe('TB-R122', () => {
  const writeCommand = 'content write @target "minuta"';
  const writeRequest = { values: { target }, operationId: 'write-draft' };

  it('checks the normalized CLI destination and leaves refused operation IDs available for retry', async () => {
    const { operation, run, write } = setup();
    expect(await run(writeCommand, writeRequest)).toMatchObject({ success: false, error: expect.stringContaining('TB-R122') });
    expect(operation).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(await run(readAll)).toMatchObject({ success: true });
    expect(await run(writeCommand, writeRequest)).toMatchObject({ success: true });
    expect(operation).toHaveBeenCalledWith(expect.objectContaining({ operationId: 'write-draft:0' }), expect.any(Function));
  });

  it('does not accept reads from the same batch or a partial or unavailable source', async () => {
    const { notes, run, write } = setup();
    const result = await run(`${readAll}, ${writeCommand}`, writeRequest);
    expect(result.data).toMatchObject({ results: [expect.anything(), expect.anything(), expect.anything(),
      expect.objectContaining({ error: expect.stringContaining('TB-R122') })] });
    expect(write).not.toHaveBeenCalled();
    notes.set(sources[2], 'alterada\nsegunda linha\n');
    expect(await run(`${readCommand(sources[2])} --end-line 1`)).toMatchObject({ success: true });
    expect(await run(writeCommand, writeRequest)).toMatchObject({ error: expect.stringContaining(sources[2]) });
    notes.delete(sources[2]);
    expect(await run(readCommand(sources[2]))).toMatchObject({ success: false });
    expect(await run(writeCommand, writeRequest)).toMatchObject({ error: expect.stringContaining('TB-R122') });
    notes.set(sources[2], 'restaurada e relida\n');
    await run(readCommand(sources[2]));
    expect(await run(writeCommand, writeRequest)).toMatchObject({ success: true });
  });

  it('isolates App, session, executor origin and subagent branch', async () => {
    const { run } = setup();
    const branch = { operationOrigin: 'subagent', operationScopeId: 'branch-1' } as const;
    expect(await run(readAll, {}, branch)).toMatchObject({ success: true });
    expect(await run(writeCommand, writeRequest, branch)).toMatchObject({ success: true });
    for (const result of await Promise.all([
      run(writeCommand, writeRequest, { ...branch, operationScopeId: 'branch-2' }),
      run(writeCommand, writeRequest, { operationOrigin: 'subagent' }),
      run(writeCommand, { ...writeRequest, sessionId: 'other-session' }, branch),
      run(writeCommand, writeRequest),
      setup().run(writeCommand, writeRequest, branch),
    ])) {
      expect(result).toMatchObject({ error: expect.stringContaining('TB-R122') });
    }
  });

  it('keeps external connections separate even with the same session and recognizes the CLI namespace across calls', async () => {
    const { run } = setup();
    const cli = { [MCP_EXECUTOR_SCOPE]: 'cli' };
    const connection1 = { [MCP_EXECUTOR_SCOPE]: 'connection:1' };
    const connection2 = { [MCP_EXECUTOR_SCOPE]: 'connection:2' };
    expect(await run(readAll, connection1)).toMatchObject({ success: true });
    expect(await run(writeCommand, { ...writeRequest, ...connection1 })).toMatchObject({ success: true });
    expect(await run(writeCommand, { ...writeRequest, ...connection2 })).toMatchObject({ error: expect.stringContaining('TB-R122') });
    expect(await run(writeCommand, { ...writeRequest, ...cli })).toMatchObject({ error: expect.stringContaining('TB-R122') });
    expect(await run(readAll, cli)).toMatchObject({ success: true });
    expect(await run(writeCommand, { ...writeRequest, ...cli })).toMatchObject({ success: true });
  });

  it('guards both move ends and paths that contain protected descendants while preserving outside writes and reads', async () => {
    const { run, copy, move } = setup();
    expect(await run('storage move "Outside.md" @target', writeRequest)).toMatchObject({ error: expect.stringContaining('TB-R122') });
    expect(await run('storage move @target "Outside.md"', writeRequest)).toMatchObject({ error: expect.stringContaining('TB-R122') });
    expect(await run('storage move @target "Outside.md"', { values: { target: 'Contextos/Advocacia' } })).toMatchObject({ error: expect.stringContaining('TB-R122') });
    expect(move).not.toHaveBeenCalled();
    expect(await run('storage copy @target "Outside.md"', writeRequest)).toMatchObject({ success: true });
    expect(copy).toHaveBeenCalled();
    expect(await run(writeCommand, { values: { target: `${root}Archive/caso.md` } })).toMatchObject({ success: true });
    expect(await setup('Outra vault').run(writeCommand, writeRequest)).toMatchObject({ success: true });
    expect(await run(readCommand(sources[0]))).toMatchObject({ success: true });
  });
});

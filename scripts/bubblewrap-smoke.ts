import { mkdtemp, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { resolveBubblewrapCommandInput } from '../packages/core/src/agent/bubblewrap-runtime.ts';
import { buildBubblewrapCommand } from '../packages/core/src/agent/bubblewrap-command.ts';
import { pinBubblewrapMountSources } from '../packages/core/src/agent/bubblewrap-fd.ts';
import type { AgentExecutionIsolationPolicy } from '../packages/core/src/agent/execution-isolation-policy.ts';

const bwrapPath = '/usr/bin/bwrap';
const runtimeReadOnlyPaths = ['/usr', '/lib', '/lib64'];
const root = await mkdtemp(join(tmpdir(), 'motion-studio-bwrap-smoke-'));
const projectRoot = join(root, 'workspace');
const privateDir = join(projectRoot, 'private');
const studioDir = join(projectRoot, '.studio');
const secretFile = join(projectRoot, '.env');
const lockedFile = join(projectRoot, 'locked.json');

function run(command: string, args: string[], env: Record<string, string>, timeoutMs = 10_000, extraFds: number[] = []): Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env, stdio: ['ignore', 'pipe', 'pipe', ...extraFds] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
    child.once('error', (error) => { clearTimeout(timer); reject(error); });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    });
  });
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

try {
  await mkdir(privateDir, { recursive: true });
  await mkdir(studioDir, { recursive: true });
  await writeFile(join(privateDir, 'secret.txt'), 'must remain hidden');
  await writeFile(join(studioDir, 'managed.txt'), 'must remain read-only');
  await writeFile(secretFile, 'secret contents must be hidden');
  await writeFile(lockedFile, 'original contents');

  const filesystem = {
    projectRoot,
    readRoots: [projectRoot],
    writeRoots: [projectRoot],
    denyReadFiles: [secretFile],
    denyReadDirs: [privateDir],
    denyWriteFiles: [lockedFile],
    denyWriteDirs: [studioDir],
    denyWriteGlobs: [],
    allowNetwork: false,
  };
  const policy: AgentExecutionIsolationPolicy = {
    filesystem,
    network: {
      providerEgress: { mode: 'deny-until-configured', allowedDomains: [] },
      jobEgress: { mode: 'deny', allowedDomains: [] },
    },
  };
  const baseInput = {
    bwrapPath,
    command: ['/usr/bin/touch', join(projectRoot, 'created-inside-sandbox')] as [string, ...string[]],
    cwd: projectRoot,
    runtimeReadOnlyPaths,
    policy,
  };

  const resolved = await resolveBubblewrapCommandInput(baseInput);
  const invocation = buildBubblewrapCommand(resolved);
  const created = await run(invocation.command, invocation.args, invocation.env);
  assert(created.code === 0, `Bubblewrap could not create a file in the writable workspace: ${created.stderr}`);
  await readFile(join(projectRoot, 'created-inside-sandbox'));
  console.log('PASS: writable workspace bind works');

  const hiddenInput = await resolveBubblewrapCommandInput({
    ...baseInput,
    command: ['/usr/bin/cat', join(projectRoot, 'private', 'secret.txt')],
  });
  const hiddenInvocation = buildBubblewrapCommand(hiddenInput);
  const hidden = await run(hiddenInvocation.command, hiddenInvocation.args, hiddenInvocation.env);
  assert(hidden.code !== 0, 'A read-denied directory was visible inside the sandbox');
  console.log('PASS: read-denied directory is hidden');

  const readonlyInput = await resolveBubblewrapCommandInput({
    ...baseInput,
    command: ['/usr/bin/touch', join(studioDir, 'should-not-exist')],
  });
  const readonlyInvocation = buildBubblewrapCommand(readonlyInput);
  const readonly = await run(readonlyInvocation.command, readonlyInvocation.args, readonlyInvocation.env);
  assert(readonly.code !== 0, 'A write-denied directory accepted a write');
  console.log('PASS: write-denied directory is read-only');

  const exactReadInput = await resolveBubblewrapCommandInput({
    ...baseInput,
    command: ['/usr/bin/python3', '-c', "import pathlib,sys; p=pathlib.Path(sys.argv[1]); assert p.exists();\ntry: p.read_bytes()\nexcept PermissionError: sys.exit(0)\nsys.exit(9)", secretFile],
  });
  const exactReadInvocation = buildBubblewrapCommand(exactReadInput);
  const exactRead = await run(exactReadInvocation.command, exactReadInvocation.args, exactReadInvocation.env);
  assert(exactRead.code === 0, `An exact read-denied file remained readable (exit=${exactRead.code}, stdout=${JSON.stringify(exactRead.stdout)}, stderr=${exactRead.stderr}, args=${JSON.stringify(exactReadInvocation.args)})`);
  console.log('PASS: exact read-denied file is masked');

  const exactWriteInput = await resolveBubblewrapCommandInput({
    ...baseInput,
    command: ['/usr/bin/python3', '-c', "import pathlib,sys; pathlib.Path(sys.argv[1]).write_text('tampered')", lockedFile],
  });
  const exactWriteInvocation = buildBubblewrapCommand(exactWriteInput);
  const exactWrite = await run(exactWriteInvocation.command, exactWriteInvocation.args, exactWriteInvocation.env);
  assert(exactWrite.code !== 0, 'An exact write-denied file accepted a write');
  assert((await readFile(lockedFile, 'utf8')) === 'original contents', 'An exact write-denied file changed on the host');
  console.log('PASS: exact write-denied file remains read-only');

  const hostInput = await resolveBubblewrapCommandInput({
    ...baseInput,
    command: ['/usr/bin/cat', '/etc/passwd'],
  });
  const hostInvocation = buildBubblewrapCommand(hostInput);
  const hostRead = await run(hostInvocation.command, hostInvocation.args, hostInvocation.env);
  assert(hostRead.code !== 0, 'Host /etc/passwd was visible inside the sandbox');
  console.log('PASS: host /etc/passwd is not mounted');



  const networkInput = await resolveBubblewrapCommandInput({
    ...baseInput,
    command: [
      '/usr/bin/python3',
      '-c',
      "import socket,sys\ntry:\n socket.create_connection(('1.1.1.1',53),timeout=2)\nexcept OSError:\n sys.exit(0)\nsys.exit(9)",
    ],
  });
  const networkInvocation = buildBubblewrapCommand(networkInput);
  const network = await run(networkInvocation.command, networkInvocation.args, networkInvocation.env, 8_000);
  assert(network.code === 0, `Network namespace did not block outbound connectivity (exit=${network.code}): ${network.stderr}`);
  console.log('PASS: outbound network is unavailable inside the sandbox');
  // Pin workspace mount sources by open directory descriptors. Rename the host
  // path after opening it: Bubblewrap must still mount the same inode through
  // /proc/self/fd rather than resolving a mutable pathname.
  {
    const pinnedInput = await resolveBubblewrapCommandInput({
      ...baseInput,
      command: ['/usr/bin/touch', join(projectRoot, 'created-through-pinned-fd')],
    });
    const pinnedInvocation = buildBubblewrapCommand(pinnedInput);
    const pinnedMounts = await pinBubblewrapMountSources(pinnedInvocation.args);
    try {
      const movedRoot = join(root, 'workspace-renamed-after-open');
      await rename(projectRoot, movedRoot);
      const pinned = await run(pinnedInvocation.command, pinnedMounts.args, pinnedInvocation.env, 10_000, pinnedMounts.stdio);
      assert(pinned.code === 0, `Bubblewrap could not mount pinned directory descriptors: ${pinned.stderr}`);
      await readFile(join(movedRoot, 'created-through-pinned-fd'));
      console.log('PASS: helper-pinned workspace mounts survive host rename');
    } finally {
      await pinnedMounts.close();
    }
  }

  console.log('Bubblewrap Linux integration smoke passed.');
} finally {
  await rm(root, { recursive: true, force: true });
}

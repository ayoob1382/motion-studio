// @vitest-environment node
/**
 * End-to-end proof: the fake Claude agent creates a v2 composition, then the real Chrome/ffmpeg renderer
 * renders that exact composition to an MP4. The agent is deliberately fake; this proves the pipeline wiring,
 * not model quality or a live Claude account.
 */
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FormatPreset, JobSummary } from '@motion-studio/shared';
import { AppConfigStore } from '../src/app-config.ts';
import { ClaudeCodeRunner } from '../src/agent/claude-code-runner.ts';
import { CreativeStore } from '../src/creatives/creative-store.ts';
import { Git } from '../src/git.ts';
import { createFfmpegTools } from '../src/media/media-tools.ts';
import { ChromeProvider } from '../src/render/chromium-provider.ts';
import { countVideoFrames } from '../src/render/encode.ts';
import { createRenderEngine } from '../src/render/renderer.ts';
import { buildTestCore } from './helpers/core-app.ts';
import { renderTools, buildRuntime } from './helpers/render-env.ts';
import { testDownloads } from './helpers/downloads.ts';
import { writeSubtitleSet } from '../src/subtitles/store.ts';
import { ApprovalBroker } from '../src/approvals/broker.ts';
import { providerTools } from '../src/bridge/provider-tools.ts';
import { MemoryVault } from '../src/secrets/vault.ts';
import { NoMediaTools } from '../src/media/media-tools.ts';
import { workspaceSettingsSchema } from '@motion-studio/shared';
import { testConfigDir } from './helpers/core-app.ts';

const tools = await renderTools('agent composition real render test');
const FAKE = new URL('./fixtures/fake-claude.mjs', import.meta.url).pathname;
const TOKEN = 'cd'.repeat(32);
const H = { 'x-motion-studio-ui': TOKEN };
const PRESET: FormatPreset = { id: 'test-wide', channel: 'Test', name: 'Wide', width: 640, height: 360, kind: 'video', extensions: ['mp4'], targetBitrateKbps: 1200 };

describe.skipIf(!tools.ok)('agent composition to real MP4', { timeout: 900_000 }, () => {
  let work: string;
  let ws: string;
  let dist: string;
  let renderTemp: string;
  let app: FastifyInstance;

  beforeAll(async () => {
    work = mkdtempSync(join(tmpdir(), 'ms-agent-real-render-'));
    ws = join(work, 'ws');
    dist = join(work, 'dist');
    renderTemp = join(work, 'render-tmp');
    mkdirSync(renderTemp, { recursive: true });
    await buildRuntime(dist);
    app = await buildTestCore({
      requireSandbox: false,
      workspace: ws,
      downloads: testDownloads(join(work, 'downloads')),
      sandbox: async () => ({ available: false, reason: 'test' }),
      appConfig: new AppConfigStore(join(work, 'config')),
      git: new Git(),
      runner: new ClaudeCodeRunner([process.execPath, FAKE], { killGraceMs: 200 }),
      doctor: async () => [],
      media: await createFfmpegTools(),
      render: createRenderEngine({
        provider: async () => new ChromeProvider({ exe: tools.chrome!.exe, kind: 'system', limits: { timeLimitMs: 30 * 60_000 } }),
      }),
      renderOptions: { distDir: dist, tempDir: renderTemp, parallel: 2, encoder: 'libx264' },
    });
    const project = await app.inject({ method: 'POST', url: '/api/projects', headers: H, payload: { name: 'Acme' } });
    expect(project.statusCode, project.body).toBe(201);
    const formats = await app.inject({ method: 'PUT', url: '/api/formats', headers: H, payload: { presets: [PRESET] } });
    expect(formats.statusCode, formats.body).toBe(200);
  }, 600_000);

  afterAll(async () => {
    await app?.close();
    delete process.env.FAKE_CLAUDE_VOICE_FILE;
    if (work) rmSync(work, { recursive: true, force: true });
  });

  async function waitJob(id: string): Promise<JobSummary> {
    const until = Date.now() + 600_000;
    while (Date.now() < until) {
      const jobs = (await app.inject({ url: '/api/jobs', headers: H })).json() as JobSummary[];
      const job = jobs.find((x) => x.id === id);
      if (job && job.state !== 'queued' && job.state !== 'running') return job;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error('timeout waiting for job');
  }

  it('renders the composition written by the agent with real Chrome and ffmpeg', async () => {
    process.env.FAKE_CLAUDE_SCENARIO = 'composition';
    process.env.FAKE_CLAUDE_STORY_COMPOSITION = '1';
    process.env.FAKE_CLAUDE_STORY_AV = '1';
    const projectDir = join(ws, 'acme');
    const speechSample = new URL('../../../site/compositions/launch-16x9/assets/audio/vo-09.mp3', import.meta.url);
    const ttsFetch = (async () => new Response(await readFile(speechSample), { status: 200, headers: { 'content-type': 'audio/mpeg' } })) as typeof fetch;
    const approvals = new ApprovalBroker({ configDir: testConfigDir(), broadcast: () => {} });
    const tts = providerTools({
      vault: new MemoryVault({ OPENAI_API_KEY: 'sk-test' }), approvals, media: NoMediaTools, fetch: ttsFetch,
      lookup: async () => [{ address: '93.184.216.34', family: 4 as const }], broadcast: () => {},
      settings: async () => workspaceSettingsSchema.parse({ schemaVersion: 1, confirmPaidProviders: false }),
    });
    const speechText = 'Subtitles stay in sync with the voice.';
    const voice = await tts.tts!({ jobId: 'tts-render-integration', kind: 'creative', projectSlug: 'acme', projectDir, creativeSlug: 'agent-generated-motion-sample', sandboxed: false, autoApproveAtStart: false, emit: () => {}, signal: new AbortController().signal }, { text: speechText, name: 'integration-voice' }) as { file: string; provider: string };
    expect(voice.provider).toBe('openai');
    expect(existsSync(join(projectDir, voice.file))).toBe(true);
    process.env.FAKE_CLAUDE_VOICE_FILE = join(projectDir, voice.file);
    // The composition contract requires every text clip to reference a declared, bundled font.
    // Resolve an installed system sans font and let the fake agent copy it into composition assets/.
    process.env.FAKE_CLAUDE_FONT = execFileSync('fc-match', ['-f', '%{file}', 'sans'], { encoding: 'utf8' }).trim();
    const created = await app.inject({
      method: 'POST',
      url: '/api/projects/acme/creatives',
      headers: H,
      payload: {
        title: 'Agent generated motion sample',
        generate: true,
        brief: { goal: 'Show voice and subtitles staying synchronized', message: 'Explain subtitle synchronization in three visual stages: voice waveform, spoken caption, then aligned audio and subtitle timelines.', formats: ['test-wide'], durationSec: 3, assets: [], notes: '' },
      },
    });
    expect(created.statusCode, created.body).toBe(201);
    const slug = created.json().slug as string;
    const generation = await waitJob((created.json().job as JobSummary).id);
    expect(generation.state, generation.error).toBe('succeeded');

    const store = new CreativeStore(join(ws, 'acme'));
    const vdir = store.outputsDir(slug, 1);
    const compositionFile = join(vdir, 'compositions', 'test-wide', 'composition.json');
    expect(existsSync(compositionFile)).toBe(true);
    const composition = JSON.parse(readFileSync(compositionFile, 'utf8'));
    expect(composition.scenes).toHaveLength(3);
    type TestClip = { type?: string; scene?: string; props?: { text?: string }; animations?: unknown[] };
    const clips: TestClip[] = (composition.tracks as Array<{ clips: TestClip[] }>).flatMap((track) => track.clips);
    expect(clips.some((clip) => clip.type === 'shape')).toBe(true);
    const labels = clips.filter((clip) => clip.type === 'text').map((clip) => clip.props?.text);
    expect(labels).toEqual(expect.arrayContaining(['1. VOICE', '2. CAPTION', '3. SYNC', 'Subtitles stay in sync with the voice.']));
    expect(new Set(clips.filter((clip) => clip.type === 'text').map((clip) => clip.scene)).size).toBe(3);
    expect(clips.filter((clip) => clip.animations?.length).length).toBeGreaterThan(3);

    const subtitles = {
      $schema: 'motion-studio/subtitles@1' as const,
      lang: 'en' as const,
      origin: 'speech' as const,
      transcript: null,
      detected: 'en',
      timing: { version: 1, format: 'test-wide', fingerprint: '0'.repeat(64) },
      cues: [
        { id: 'voice-line', start: 0, end: 2090, text: 'Subtitles stay in sync with the voice.' },
      ],
    };
    await writeSubtitleSet(store.dir(slug), subtitles);
    const subtitleTrack = (composition.tracks as Array<{ kind: string; clips: TestClip[] }>).find((track) => track.kind === 'subtitles');
    expect(subtitleTrack?.clips.some((clip) => clip.type === 'subtitles')).toBe(true);
    const voiceTrack = (composition.tracks as Array<{ kind: string; clips: Array<TestClip & { src?: string }> }>).find((track) => track.kind === 'audio');
    expect(voiceTrack?.clips.some((clip) => clip.type === 'audio' && clip.src === 'assets/voice.mp3')).toBe(true);
    expect(subtitles.cues).toHaveLength(1);
    expect(subtitles.cues[0]?.text).toBe('Subtitles stay in sync with the voice.');

    const renderRequest = await app.inject({
      method: 'POST',
      url: `/api/projects/acme/creatives/${slug}/versions/1/render`,
      headers: H,
      payload: {},
    });
    expect(renderRequest.statusCode, renderRequest.body).toBe(202);
    const rendered = await waitJob(renderRequest.json().id);
    expect(rendered.state, rendered.error).toBe('succeeded');

    const output = join(vdir, 'test-wide.mp4');
    expect(existsSync(output)).toBe(true);
    expect(await countVideoFrames(tools.ffmpeg!, output)).toMatchObject({ frames: 90, width: 640, height: 360 });
    // The final MP4 must carry the generated voice track, not merely an audio clip in composition.json.
    expect(() => execFileSync(tools.ffmpeg!.path, ['-v', 'error', '-i', output, '-map', '0:a:0', '-f', 'null', '-'], { stdio: 'pipe' })).not.toThrow();
    // A valid MP4 can still be a useless solid-colour render. Sample the actual encoded frames and
    // require visible change across time so this integration test catches a blank/static composition.
    const frameHashes = execFileSync(tools.ffmpeg!.path, ['-v', 'error', '-i', output, '-vf', 'fps=2', '-f', 'framemd5', '-'], { encoding: 'utf8' })
      .split('\n')
      .filter((line) => /^\s*\d+,\s*\d+,\s*\d+,\s*\d+,\s*\d+,\s*[a-f0-9]{32}$/i.test(line))
      .map((line) => line.split(',').at(-1)!.trim());
    expect(new Set(frameHashes).size, 'the agent composition must visibly animate, not render as a solid-colour frame').toBeGreaterThan(2);
    const versions = await store.readVersions(slug);
    expect(versions[0]!.outputs[0]).toMatchObject({ format: 'test-wide', file: 'test-wide.mp4', width: 640, height: 360, verified: true, subtitles: { lang: 'en' } });
    if (process.env.MS_RENDER_ARTIFACT_DIR) {
      mkdirSync(process.env.MS_RENDER_ARTIFACT_DIR, { recursive: true });
      copyFileSync(output, join(process.env.MS_RENDER_ARTIFACT_DIR, 'motion-studio-agent-real-render.mp4'));
    }
  }, 900_000);
});

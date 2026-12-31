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
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FormatPreset, JobSummary, SubtitleCue } from '@motion-studio/shared';
import type { Transcriber } from '../src/analysis/video-analysis.ts';
import type { BridgeContext } from '../src/bridge/bridge.ts';
import type { CreativeRef, TurnSettledHook } from '../src/creatives/creative-turns.ts';
import { JobQueue } from '../src/jobs/job-queue.ts';
import { AppConfigStore } from '../src/app-config.ts';
import { ClaudeCodeRunner } from '../src/agent/claude-code-runner.ts';
import { CreativeStore } from '../src/creatives/creative-store.ts';
import { Git } from '../src/git.ts';
import { createFfmpegTools } from '../src/media/media-tools.ts';
import { ChromeProvider } from '../src/render/chromium-provider.ts';
import { countVideoFrames, findFfmpeg } from '../src/render/encode.ts';
import { createRenderEngine } from '../src/render/renderer.ts';
import { buildTestCore } from './helpers/core-app.ts';
import { renderTools, buildRuntime } from './helpers/render-env.ts';
import { testDownloads } from './helpers/downloads.ts';
import { readSubtitleSet } from '../src/subtitles/store.ts';
import { SUBTITLES_LANE, SubtitlesService } from '../src/subtitles/subtitles-job.ts';
import { subtitlesTools } from '../src/subtitles/subtitles-tools.ts';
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
    expect(labels).toEqual(expect.arrayContaining(['1. VOICE', '2. CAPTION', '3. SYNC', 'LIVE CAPTION']));
    // Spoken words are rendered by the subtitle track below; do not duplicate the full sentence as decorative text.
    expect(labels).not.toContain(speechText);
    expect(new Set(clips.filter((clip) => clip.type === 'text').map((clip) => clip.scene)).size).toBe(3);
    expect(clips.filter((clip) => clip.animations?.length).length).toBeGreaterThan(3);

    // Exercise the actual agent tool lifecycle: the tool is requested during a creative turn,
    // and transcription starts only when that turn settles successfully. No subtitle JSON is hand-written.
    const queue = new JobQueue({ concurrency: 2, lanes: { [SUBTITLES_LANE]: 1 } });
    const transcriber: Transcriber = {
      plan: async () => ({ run: 'whisper' }),
      settings: async () => ({ method: 'whisper' }),
      prepareChoice: async () => ({}),
      recheck: async () => { throw new Error('not asked'); },
      transcribe: async () => ({
        kind: 'whisper-small',
        segments: [],
        words: [
          { from: 0.1, to: 0.35, text: 'Subtitles' },
          { from: 0.4, to: 0.55, text: 'stay' },
          { from: 0.6, to: 0.7, text: 'in' },
          { from: 0.75, to: 1.0, text: 'sync' },
          { from: 1.05, to: 1.25, text: 'with' },
          { from: 1.3, to: 1.45, text: 'the' },
          { from: 1.5, to: 1.9, text: 'voice.' },
        ],
        language: 'en',
      }),
    } as unknown as Transcriber;
    const subtitleService = new SubtitlesService({
      queue, transcriber, ffmpeg: () => findFfmpeg(), media: NoMediaTools,
      turns: { noteFromTurn: async () => {} }, commits: { touch: () => {} },
      broadcast: () => {}, presets: async () => [PRESET],
    });
    let settle!: TurnSettledHook;
    const turnRef: CreativeRef = { root: ws, projectSlug: 'acme', projectDir, creativeSlug: slug };
    const agentSubtitleTools = subtitlesTools({
      subtitles: subtitleService,
      translate: { start: async () => { throw new Error('translation is not part of this test'); } },
      turns: {
        onTurnSettled: (fn) => { settle = fn; },
        noteFromTurn: async () => {},
        setSubtitlesDrawn: async () => {},
        start: async () => ({ id: 'unused-style-turn' }) as JobSummary,
        memberOf: async () => null,
        queueWaiting: async () => null,
      },
      commits: { touch: () => {} }, broadcast: () => {},
    });
    const bridgeContext = {
      jobId: 'agent-subtitle-turn', kind: 'creative', projectSlug: 'acme', projectDir, creativeSlug: slug,
      sandboxed: false, autoApproveAtStart: false, emit: () => {}, signal: new AbortController().signal,
      appScope: { root: ws, projectSlug: 'acme', projectDir, creativeSlug: slug, version: 1 },
    } as unknown as BridgeContext;
    expect(await agentSubtitleTools.start_subtitles(bridgeContext, { drawn: false, lang: 'en' })).toEqual({ started: true, when: 'after-turn' });
    await settle(turnRef, 'agent-subtitle-turn', { state: 'succeeded', savedVersion: 1, stopped: false });
    const subtitleSet = await vi.waitFor(async () => {
      const result = await readSubtitleSet(store.dir(slug), 'en');
      expect(result).not.toBeNull();
      return result!;
    }, { timeout: 30_000 });
    await queue.whenIdle();
    const subtitles = subtitleSet.set;
    expect(subtitles.origin).toBe('speech');
    expect(subtitles.cues.length).toBeGreaterThan(0);
    expect(subtitles.cues.map((cue: SubtitleCue) => cue.text).join(' ')).toContain('Subtitles');
    // Every generated cue must stay inside the real voice clip's interval (0–2.09 s).
    expect(subtitles.cues.every((cue: SubtitleCue) => cue.start >= 0 && cue.end <= 2090)).toBe(true);
    expect(Math.min(...subtitles.cues.map((cue: SubtitleCue) => cue.start))).toBe(100);
    expect(Math.max(...subtitles.cues.map((cue: SubtitleCue) => cue.end))).toBeLessThanOrEqual(2090);
    const subtitleTrack = (composition.tracks as Array<{ kind: string; clips: TestClip[] }>).find((track) => track.kind === 'subtitles');
    expect(subtitleTrack?.clips.some((clip) => clip.type === 'subtitles')).toBe(true);
    const voiceTrack = (composition.tracks as Array<{ kind: string; clips: Array<TestClip & { src?: string }> }>).find((track) => track.kind === 'audio');
    expect(voiceTrack?.clips.some((clip) => clip.type === 'audio' && clip.src === 'assets/voice.mp3')).toBe(true);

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

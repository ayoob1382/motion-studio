#!/usr/bin/env node
// Test double for the `claude` CLI. Scenario via FAKE_CLAUDE_SCENARIO: ok | tool | usage_stream | crash | hang | hang_ignore_term | garbage | error_result | leak_fd | render | render_missing_once | render_never | render_then_crash | render_touch | brand | brand_invalid | brand_many_dropped | brand_big_guidelines | brand_symlink_summary | brand_outside_assets | brand_mixed | composition | composition_invalid | composition_layer | composition_edit
// Output contract v2 (Task 5b): `composition` writes a valid composition folder per format of the block, tagged with
// FAKE_CLAUDE_COMP_TAG (default: the version folder, so every turn differs). The default fixture is deliberately simple;
// FAKE_CLAUDE_STORY_COMPOSITION=1 opts into a three-scene seed→roots→sprout educational sequence for the real-render test.
// `composition_invalid` writes an invalid one (fps 7) on the first attempt and a valid one in the fix attempt
// (FAKE_CLAUDE_ALWAYS_INVALID=1: every attempt); `composition_layer` adds an html layer that calls fetch (advisory warning).
// FAKE_CLAUDE_NO_SCENES=1: compositions without scenes (normalisation adds one). FAKE_CLAUDE_SYMLINKS=<json [[name, target], …]>:
// composition turns then plant those symlinks under the version folder.
// FAKE_CLAUDE_STRAY=1: composition turns also write a media file and a manifest.json next to the compositions.
// FAKE_CLAUDE_FONT=<file>: composition turns declare that font (family Mono, weight 700) and copy it into assets/.
// FAKE_CLAUDE_TEXT=1 / FAKE_CLAUDE_IMAGE=1: composition turns add a text clip `title` (text FAKE_CLAUDE_TEXT_VALUE, default "Hello") / an svg clip `logo` (assets/logo.svg).
// FAKE_CLAUDE_BRIDGE_CALLS=<json [[tool, args], …]>: before finishing, calls the studio bridge (as the MCP server would) and
// appends `{ tool, status, body }` per call to FAKE_CLAUDE_BRIDGE_LOG.
// FAKE_CLAUDE_GROUP_CALLS / FAKE_CLAUDE_GROUP_REPORT_CALLS=<json [[tool, args], …]> (phase 3 of the single agent): a coordinator
// prompt (its `motion-studio-group` fence) calls the studio bridge with them in its plan / report run, logged to
// FAKE_CLAUDE_BRIDGE_LOG with the phase.
// FAKE_CLAUDE_NO_FFMPEG=1: render placeholder media even with ffmpeg installed, each file with its own content.
// FAKE_CLAUDE_EXTRA_FILES=<json array of manifest entries>: render also writes those files (content `agent:<file>`) and lists
// the entries whose `format` is set (an entry without one only writes its file).
// FAKE_CLAUDE_MANIFEST_PATCH=<json object>: merged into every manifest entry the render writes (e.g. a fake followsFormat).
// FAKE_CLAUDE_HARDLINK=<file>: after render, hard-links outputDir/<file> to outputDir/<file>.lnk.
// FAKE_CLAUDE_SYMLINK_AT=<name>=<target>: after render, puts a symlink outputDir/<name> → <target>.
// FAKE_CLAUDE_BG_WRITE=<path>: leaves a background child (same process group) that writes <path> one second later.
// FAKE_CLAUDE_TAMPER=1: brand/describe turns also overwrite brand/brand-kit.json and assets/assets.json directly.
// FAKE_CLAUDE_SYMLINK_BRAND=<dir>: describe turns move brand/ to <dir>, tamper the kit there and leave a symlink.
// FAKE_CLAUDE_WAIT_FILE=<path>: brand/describe turns wait for that file to exist before finishing.
// The final result carries `usage` (per run: in 10 / out 100 / cache read 1000 / cache write 200) and `modelUsage` +
// `total_cost_usd` (0.01 per run). Those two are cumulative over a resumed session in the real CLI: with
// FAKE_CLAUDE_USAGE_FILE=<path> the fake counts its runs there and reports run count × the per-run values.
// usage_stream: two assistant events sharing one message id (with usage), like the real stream-json.
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, copyFileSync, cpSync, existsSync, linkSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';

const args = process.argv.slice(2);
// The MCP config file as claude sees it at startup (mode and contents), when one is passed.
const mcpConfigAt = process.argv.indexOf('--mcp-config');
const mcpConfigFile = mcpConfigAt >= 0 ? (() => { const p = process.argv[mcpConfigAt + 1]; try { return { path: p, mode: statSync(p).mode & 0o777, content: readFileSync(p, 'utf8') }; } catch { return { path: p, mode: null, content: null }; } })() : null;
// The token file named by the MCP config, as claude sees it at startup.
const tokenFile = (() => { try { const p = JSON.parse(mcpConfigFile.content).mcpServers.studio.env.MOTION_STUDIO_BRIDGE_TOKEN_FILE; return { path: p, mode: statSync(p).mode & 0o777, content: readFileSync(p, 'utf8') }; } catch { return null; } })();
if (process.env.FAKE_CLAUDE_ARGS_FILE) writeFileSync(process.env.FAKE_CLAUDE_ARGS_FILE, JSON.stringify({ args, tokenFile, cwd: process.cwd(), pid: process.pid, env: process.env.MS_TEST_ENV ?? null, mcpTimeout: process.env.MCP_TOOL_TIMEOUT ?? null, envKeys: Object.keys(process.env), cacheEnv: Object.fromEntries(['npm_config_cache','PIP_CACHE_DIR','XDG_CACHE_HOME','PUPPETEER_SKIP_DOWNLOAD','HOME'].map((k) => [k, process.env[k] ?? null])), mcpConfigFile }));
if (args[0] === '--version') { console.log('9.9.9 (Claude Code)'); process.exit(0); }
if (args[0] === 'auth' && args[1] === 'status') {
  const loggedIn = process.env.FAKE_CLAUDE_LOGGED_IN !== '0';
  console.log(JSON.stringify({ loggedIn }));
  process.exit(loggedIn ? 0 : 1);
}

const scenario = process.env.FAKE_CLAUDE_SCENARIO ?? 'ok';
const resumeAt = args.indexOf('--resume');
const resumed = resumeAt >= 0 ? args[resumeAt + 1] : null;
const sessionId = resumed ? (args.includes('--fork-session') ? `${resumed}-fork` : resumed) : 'fake-session-1';
const hasFfmpeg = () => spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0;
// Real (tiny) media when ffmpeg is installed, so tests that use real MediaTools see valid files. Tagged with `tag` (the
// version folder, or FAKE_CLAUDE_MEDIA_TAG), so every turn's media differ, as its compositions do (decision 1060: a turn
// whose outputs are all the latest version's makes no version).
const writeMedia = (file, f, durationSec, tag) => {
  if (process.env.FAKE_CLAUDE_NO_FFMPEG) { writeFileSync(file, `fake-media:${f.id}:${Date.now()}:${Math.random()}`); return; }
  if (!ffmpegOk) { writeFileSync(file, `fake-media:${tag}`); return; }
  const input = ['-f', 'lavfi', '-i', `color=c=blue:s=${f.width}x${f.height}${f.kind === 'video' ? `:d=${durationSec}:r=5` : ''}`];
  const meta = ['-metadata', `comment=${tag}`];
  const output = f.kind === 'video' ? ['-pix_fmt', 'yuv420p', ...meta, file] : ['-frames:v', '1', ...meta, file];
  const r = spawnSync('ffmpeg', ['-y', '-loglevel', 'error', ...input, ...output], { stdio: 'ignore' });
  if (r.status !== 0) writeFileSync(file, 'fake-media');
};
const ffmpegOk = !process.env.FAKE_CLAUDE_NO_FFMPEG && hasFfmpeg();
const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let currentPrompt = '';
const describeBlockEarly = () => /```motion-studio-describe\n/.test(currentPrompt);

const rl = createInterface({ input: process.stdin });
rl.once('line', async (line) => {
  const msg = JSON.parse(line);
  const prompt = typeof msg.message?.content === 'string' ? msg.message.content : '';
  currentPrompt = prompt;
  if (process.env.FAKE_CLAUDE_PROMPT_FILE) appendFileSync(process.env.FAKE_CLAUDE_PROMPT_FILE, `${JSON.stringify({ prompt, args })}\n`);
  // Same rule as parseStudioBlock: the last motion-studio fence wins.
  const block = (() => { const m = [...prompt.matchAll(/```motion-studio\n([\s\S]*?)\n```/g)].at(-1); return m ? JSON.parse(m[1]) : null; })();
  const isFix = prompt.includes('do not meet the contract');
  const render = (skipLast) => {
    mkdirSync(block.outputDir, { recursive: true });
    mkdirSync(block.workDir, { recursive: true });
    writeFileSync(join(block.workDir, 'scene.txt'), `${prompt.length}:${Date.now()}`);
    const formats = skipLast ? block.formats.slice(0, -1) : block.formats;
    const files = formats.map((f) => {
      const file = `${f.id}.${f.extensions[0]}`;
      writeMedia(join(block.outputDir, file), f, block.durationSec ?? 10, process.env.FAKE_CLAUDE_MEDIA_TAG ?? block.outputDir.split('/').pop());
      return { format: f.id, file, width: f.width, height: f.height, ...(f.kind === 'video' ? { durationSec: block.durationSec ?? 10 } : {}) };
    });
    for (const extra of JSON.parse(process.env.FAKE_CLAUDE_EXTRA_FILES ?? '[]')) {
      writeFileSync(join(block.outputDir, extra.file), `agent:${extra.file}`);
      if (extra.format) files.push(extra);
    }
    const patch = JSON.parse(process.env.FAKE_CLAUDE_MANIFEST_PATCH ?? '{}');
    writeFileSync(join(block.outputDir, 'manifest.json'), JSON.stringify({ schemaVersion: 1, files: files.map((x) => ({ ...x, ...patch })), tools: ['fake'], renderCommand: 'node render.js' }));
    if (process.env.FAKE_CLAUDE_HARDLINK) linkSync(join(block.outputDir, process.env.FAKE_CLAUDE_HARDLINK), join(block.outputDir, `${process.env.FAKE_CLAUDE_HARDLINK}.lnk`));
    if (process.env.FAKE_CLAUDE_SYMLINK_AT) { const [name, target] = process.env.FAKE_CLAUDE_SYMLINK_AT.split('='); symlinkSync(target, join(block.outputDir, name)); }
    if (process.env.FAKE_CLAUDE_BG_WRITE) spawn('sh', ['-c', `sleep 1; echo late > "$0"`, process.env.FAKE_CLAUDE_BG_WRITE], { stdio: 'ignore' });
  };
  const writeCompositions = (mode) => {
    mkdirSync(block.workDir, { recursive: true });
    writeFileSync(join(block.workDir, 'scene.txt'), `${prompt.length}:${Date.now()}`);
    const tag = process.env.FAKE_CLAUDE_COMP_TAG ?? block.outputDir.split('/').pop();
    for (const f of block.formats) {
      const dir = f.compositionDir ?? join(block.outputDir, 'compositions', f.id);
      mkdirSync(dir, { recursive: true });
      const still = f.kind === 'image';
      let duration = still ? 0 : (process.env.FAKE_CLAUDE_DURATION ? Number(process.env.FAKE_CLAUDE_DURATION) : (block.durationSec ?? 10));
      if (f.maxDurationSec) duration = Math.min(duration, f.maxDurationSec);
      const half = Math.round(duration * 5) / 10;
      if (process.env.FAKE_CLAUDE_STORY_COMPOSITION && !still) {
        const storyFonts = process.env.FAKE_CLAUDE_FONT ? [{ family: 'Mono', src: 'assets/Mono.woff2', weight: 700 }] : [];
        if (storyFonts.length) { mkdirSync(join(dir, 'assets'), { recursive: true }); copyFileSync(process.env.FAKE_CLAUDE_FONT, join(dir, 'assets', 'Mono.woff2')); }
        const third = Math.round((duration / 3) * 10) / 10;
        const storyScenes = [
          { id: 'seed', name: 'A seed', start: 0, duration: third },
          { id: 'roots', name: 'Roots form', start: third, duration: third },
          { id: 'sprout', name: 'A sprout', start: third * 2, duration: Math.round((duration - third * 2) * 10) / 10 },
        ];
        const soilY = Math.round(f.height * 0.76);
        const soil = { id: 'soil', name: 'Soil', type: 'shape', start: 0, duration, props: { x: 0, y: soilY, width: f.width, height: f.height - soilY, fill: '#65452f' } };
        const visualClips = [
          { id: 'background', name: 'Night sky', type: 'shape', start: 0, duration, props: { x: 0, y: 0, width: f.width, height: f.height, fill: '#101827' } },
          soil,
          { id: 'seed-visual', name: 'Seed', type: 'shape', scene: 'seed', start: 0, duration: third, props: { x: Math.round(f.width * 0.46), y: soilY - 25, width: 42, height: 42, radius: 21, fill: '#b77945' }, animations: [{ preset: 'popIn', duration: 0.7 }] },
          { id: 'seed-roots', name: 'Seed with roots', type: 'shape', scene: 'roots', start: third, duration: third, props: { x: Math.round(f.width * 0.46), y: soilY - 25, width: 42, height: 42, radius: 21, fill: '#b77945' }, animations: [{ preset: 'fadeIn', duration: 0.4 }] },
          { id: 'main-root', name: 'Main root', type: 'shape', scene: 'roots', start: third, duration: third, props: { x: Math.round(f.width * 0.49), y: soilY + 10, width: 7, height: 58, radius: 3, fill: '#e8d2a6' }, animations: [{ preset: 'fadeIn', duration: 0.8 }] },
          { id: 'root-left', name: 'Left root', type: 'shape', scene: 'roots', start: third + 0.25, duration: third - 0.25, props: { x: Math.round(f.width * 0.43), y: soilY + 35, width: 42, height: 5, radius: 2, rotation: 28, fill: '#e8d2a6' }, animations: [{ preset: 'slideRight', duration: 0.7 }] },
          { id: 'root-right', name: 'Right root', type: 'shape', scene: 'roots', start: third + 0.4, duration: third - 0.4, props: { x: Math.round(f.width * 0.51), y: soilY + 43, width: 42, height: 5, radius: 2, rotation: -28, fill: '#e8d2a6' }, animations: [{ preset: 'slideLeft', duration: 0.7 }] },
          { id: 'stem', name: 'Growing stem', type: 'shape', scene: 'sprout', start: third * 2, duration: third, props: { x: Math.round(f.width * 0.49), y: soilY - 5, width: 9, height: 112, radius: 4, fill: '#5bd18b' }, animations: [{ prop: 'y', from: 0, to: -107, duration: 2.2, ease: 'ease-out' }] },
          { id: 'leaf-left', name: 'Left leaf', type: 'shape', scene: 'sprout', start: third * 2 + 0.8, duration: third - 0.8, props: { x: Math.round(f.width * 0.39), y: soilY - 100, width: 52, height: 23, radius: 12, rotation: -24, fill: '#5bd18b' }, animations: [{ preset: 'popIn', duration: 0.5 }] },
          { id: 'leaf-right', name: 'Right leaf', type: 'shape', scene: 'sprout', start: third * 2 + 1.05, duration: third - 1.05, props: { x: Math.round(f.width * 0.51), y: soilY - 125, width: 52, height: 23, radius: 12, rotation: 24, fill: '#78e0a0' }, animations: [{ preset: 'popIn', duration: 0.5 }] },
        ];
        const textClips = [
          { id: 'seed-title', type: 'text', scene: 'seed', start: 0.15, duration: third - 0.2, props: { x: 20, y: 18, width: f.width - 40, height: 42, text: '1. A SEED', fontFamily: 'Mono', fontSize: 25, fontWeight: 700, color: '#ffffff', align: 'center' }, animations: [{ preset: 'slideUp', duration: 0.5 }] },
          { id: 'seed-note', type: 'text', scene: 'seed', start: 0.55, duration: third - 0.6, props: { x: 24, y: 62, width: f.width - 48, height: 30, text: 'Life begins beneath the soil', fontFamily: 'Mono', fontSize: 14, color: '#dce6f2', align: 'center' } },
          { id: 'root-title', type: 'text', scene: 'roots', start: third + 0.15, duration: third - 0.2, props: { x: 20, y: 18, width: f.width - 40, height: 42, text: '2. ROOTS FORM', fontFamily: 'Mono', fontSize: 25, fontWeight: 700, color: '#ffffff', align: 'center' }, animations: [{ preset: 'slideUp', duration: 0.5 }] },
          { id: 'root-note', type: 'text', scene: 'roots', start: third + 0.55, duration: third - 0.6, props: { x: 24, y: 62, width: f.width - 48, height: 30, text: 'Roots absorb water and minerals', fontFamily: 'Mono', fontSize: 14, color: '#dce6f2', align: 'center' } },
          { id: 'sprout-title', type: 'text', scene: 'sprout', start: third * 2 + 0.15, duration: third - 0.2, props: { x: 20, y: 18, width: f.width - 40, height: 42, text: '3. A SPROUT', fontFamily: 'Mono', fontSize: 25, fontWeight: 700, color: '#ffffff', align: 'center' }, animations: [{ preset: 'slideUp', duration: 0.5 }] },
          { id: 'sprout-note', type: 'text', scene: 'sprout', start: third * 2 + 0.55, duration: third - 0.6, props: { x: 24, y: 62, width: f.width - 48, height: 30, text: 'The stem grows toward the light', fontFamily: 'Mono', fontSize: 14, color: '#dce6f2', align: 'center' } },
        ];
        const storyComposition = {
          $schema: 'motion-studio/composition@1', width: f.width, height: f.height, fps: 30, duration, background: '#101827', fonts: storyFonts,
          scenes: storyScenes,
          tracks: [
            { id: 'visual', kind: 'visual', clips: visualClips },
            { id: 'text', kind: 'text', clips: textClips },
          ],
        };
        if (process.env.FAKE_CLAUDE_STORY_AV) {
          mkdirSync(join(dir, 'assets'), { recursive: true });
          const voice = join(dir, 'assets', 'voice.wav');
          const audio = spawnSync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', `sine=frequency=440:duration=${duration}`, '-ar', '48000', '-ac', '2', voice], { stdio: 'ignore' });
          if (audio.status !== 0) throw new Error('could not create the story voice fixture');
          storyComposition.tracks.push(
            { id: 'voice', kind: 'audio', clips: [{ id: 'voice-over', type: 'audio', src: 'assets/voice.wav', start: 0, duration, role: 'voice', script: 'A seed grows roots, then a stem and leaves.' }] },
            { id: 'subtitles', kind: 'subtitles', clips: [{ id: 'spoken-lines', type: 'subtitles', start: 0, duration, props: { fontSize: 20, fontWeight: 700, color: '#ffffff', align: 'center', position: 'bottom', margin: 18, maxWidth: 0.9, background: '#101827dd', boxPadding: 8, boxRadius: 6, entrance: 'fade', entranceSec: 0.12 } }] },
          );
        }
        writeFileSync(join(dir, 'composition.json'), JSON.stringify(storyComposition, null, 2));
        continue;
      }
      const clips = [{ id: 'bg', name: `${tag}`, type: 'shape', start: 0, duration, props: { x: 0, y: 0, width: f.width, height: f.height, fill: '#2060c0' } }];
      // Opt-in visual fixture for the agent→renderer integration test: moving, contrasting foreground shapes.
      // Keep the default fixture unchanged for tests that exercise composition contracts rather than visual output.
      if (process.env.FAKE_CLAUDE_RICH_COMPOSITION && !still) {
        clips.splice(0, clips.length,
          { id: 'bg', name: 'Dark background', type: 'shape', start: 0, duration, props: { x: 0, y: 0, width: f.width, height: f.height, fill: '#101827' } },
          { id: 'orbit', name: 'Moving cyan circle', type: 'shape', start: 0, duration, props: { x: 24, y: Math.round(f.height * 0.38), width: 44, height: 44, radius: 22, fill: '#36c5f0' }, animations: [{ preset: 'popIn', duration: 0.6 }, { prop: 'x', from: 24, to: Math.round(f.width * 0.55), duration }] },
          { id: 'accent', name: 'Orange accent', type: 'shape', start: half, duration: Math.max(0.1, duration - half), props: { x: Math.round(f.width * 0.72), y: Math.round(f.height * 0.4), width: 38, height: 38, radius: 8, fill: '#ff9f43' }, animations: [{ preset: 'slideLeft', duration: 0.8 }, { preset: 'popIn', duration: 0.5 }] },
        );
      }
      if (mode === 'layer') {
        mkdirSync(join(dir, 'layers'), { recursive: true });
        writeFileSync(join(dir, 'layers', 'fx.html'), '<!doctype html><html><body><script>\nfetch("https://example.com/data.json");\n</script></body></html>');
        clips.push({ id: 'fx', type: 'html', src: 'layers/fx.html', start: 0, duration, props: { x: 0, y: 0, width: f.width, height: f.height } });
      }
      // FAKE_CLAUDE_TEXT=1: a text clip `title` ("Hello"); FAKE_CLAUDE_IMAGE=1: an svg clip `logo` (assets/logo.svg).
      if (process.env.FAKE_CLAUDE_TEXT) clips.push({ id: 'title', name: 'Title', type: 'text', start: 0, duration, props: { x: 10, y: 10, width: 200, height: 40, text: process.env.FAKE_CLAUDE_TEXT_VALUE ?? 'Hello', fontSize: 20, color: '#ffffff' } });
      if (process.env.FAKE_CLAUDE_IMAGE) {
        mkdirSync(join(dir, 'assets'), { recursive: true });
        writeFileSync(join(dir, 'assets', 'logo.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20"/>');
        clips.push({ id: 'logo', type: 'svg', src: 'assets/logo.svg', start: 0, duration, props: { x: 0, y: 0, width: 40, height: 20 } });
      }
      // FAKE_CLAUDE_FONT=<file>: the composition declares that font (copied to assets/Mono.woff2, weight 700).
      const fonts = process.env.FAKE_CLAUDE_FONT ? [{ family: 'Mono', src: 'assets/Mono.woff2', weight: 700 }] : [];
      if (fonts.length) { mkdirSync(join(dir, 'assets'), { recursive: true }); copyFileSync(process.env.FAKE_CLAUDE_FONT, join(dir, 'assets', 'Mono.woff2')); }
      // FAKE_CLAUDE_VECTOR=1 (identity formats): one full-frame svg clip `mark` instead; FAKE_CLAUDE_VECTOR_DARK=always|fix
      // adds the logo's negative clip `dark` (assets/logo-dark.svg) always, or only in the fix attempt.
      if (process.env.FAKE_CLAUDE_VECTOR) {
        mkdirSync(join(dir, 'assets'), { recursive: true });
        const vsvg = (fill) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10" fill="${fill}"/></svg>`;
        writeFileSync(join(dir, 'assets', 'logo.svg'), vsvg('#111111'));
        clips.splice(0, clips.length, { id: 'mark', type: 'svg', src: 'assets/logo.svg', start: 0, duration: 0, props: { fit: 'contain' } });
        const dark = process.env.FAKE_CLAUDE_VECTOR_DARK;
        if (dark === 'always' || (dark === 'fix' && isFix)) {
          writeFileSync(join(dir, 'assets', 'logo-dark.svg'), vsvg('#eeeeee'));
          clips.push({ id: 'dark', type: 'svg', src: 'assets/logo-dark.svg', start: 0, duration: 0, hidden: true, props: { fit: 'contain' } });
        }
      }
      const composition = {
        $schema: 'motion-studio/composition@1', width: f.width, height: f.height, fps: mode === 'invalid' ? 7 : 30, duration, background: '#101010', fonts,
        scenes: still || process.env.FAKE_CLAUDE_NO_SCENES ? [] : [{ id: 'one', start: 0, duration: half }, { id: 'two', start: half, duration: Math.round((duration - half) * 10) / 10 }],
        tracks: [{ id: 'visual', kind: 'visual', clips }],
      };
      // FAKE_CLAUDE_VOICE=1 (Phase 12): an audio track with a voice clip `vo` (script FAKE_CLAUDE_VOICE_SCRIPT, default
      // "Welcome to Acme", 2 s) and a voice clip `vo2` without a script (1 s), both with their files in assets/.
      if (process.env.FAKE_CLAUDE_VOICE && !still) {
        mkdirSync(join(dir, 'assets'), { recursive: true });
        writeFileSync(join(dir, 'assets', 'vo.mp3'), 'voice-one');
        writeFileSync(join(dir, 'assets', 'vo2.mp3'), 'voice-two');
        composition.tracks.push({ id: 'voices', kind: 'audio', clips: [
          { id: 'vo', name: 'Voice', type: 'audio', src: 'assets/vo.mp3', start: 0, duration: 2, role: 'voice', script: process.env.FAKE_CLAUDE_VOICE_SCRIPT ?? 'Welcome to Acme' },
          { id: 'vo2', name: 'Second voice', type: 'audio', src: 'assets/vo2.mp3', start: 2, duration: 1, role: 'voice' },
        ] });
      }
      writeFileSync(join(dir, 'composition.json'), JSON.stringify(composition, null, 2));
      // FAKE_CLAUDE_COMP_FILES=<json [[path, content], …]>: extra files the agent puts in every composition folder.
      for (const [rel, content] of JSON.parse(process.env.FAKE_CLAUDE_COMP_FILES ?? '[]')) {
        mkdirSync(dirname(join(dir, rel)), { recursive: true });
        writeFileSync(join(dir, rel), content);
      }
      if (process.env.FAKE_CLAUDE_STRAY) writeFileSync(join(block.outputDir, `${f.id}.mp4`), 'agent media');
    }
    if (process.env.FAKE_CLAUDE_STRAY) writeFileSync(join(block.outputDir, 'manifest.json'), JSON.stringify({ schemaVersion: 1, files: [], renderCommand: 'node render.js' }));
    // FAKE_CLAUDE_DIRS=<json [rel, …]>: empty folders the agent leaves under the version folder (Claude Code's `.claude/.cc-writes`).
    for (const rel of JSON.parse(process.env.FAKE_CLAUDE_DIRS ?? '[]')) mkdirSync(join(block.outputDir, rel), { recursive: true });
    for (const [name, target] of JSON.parse(process.env.FAKE_CLAUDE_SYMLINKS ?? '[]')) {
      mkdirSync(dirname(join(block.outputDir, name)), { recursive: true });
      spawnSync('rm', ['-rf', join(block.outputDir, name)]);
      symlinkSync(target, join(block.outputDir, name));
    }
  };
  // FAKE_CLAUDE_SEED_SNAPSHOT=<dir>: before doing anything, copies the version folder's `compositions/` as the run finds it
  // (the drafts the core seeded) to <dir> (nothing when there is none; a repair attempt copies nothing).
  if (block && !isFix && process.env.FAKE_CLAUDE_SEED_SNAPSHOT && existsSync(join(block.outputDir, 'compositions'))) {
    cpSync(join(block.outputDir, 'compositions'), process.env.FAKE_CLAUDE_SEED_SNAPSHOT, { recursive: true, force: true });
  }
  // `composition_edit`: edits the drafts in place, like a real change: only `background` of composition.json becomes
  // FAKE_CLAUDE_EDIT_BG (default #ff0000), in FAKE_CLAUDE_EDIT_FORMAT only when set; everything else is left as found.
  if (block && scenario === 'composition_edit') {
    for (const f of block.formats) {
      if (process.env.FAKE_CLAUDE_EDIT_FORMAT && f.id !== process.env.FAKE_CLAUDE_EDIT_FORMAT) continue;
      const file = join(f.compositionDir ?? join(block.outputDir, 'compositions', f.id), 'composition.json');
      const c = JSON.parse(readFileSync(file, 'utf8'));
      c.background = process.env.FAKE_CLAUDE_EDIT_BG ?? '#ff0000';
      writeFileSync(file, JSON.stringify(c, null, 2));
    }
  }
  if (block && scenario === 'composition') writeCompositions('valid');
  if (block && scenario === 'composition_layer') writeCompositions('layer');
  if (block && scenario === 'composition_invalid') writeCompositions(!isFix || process.env.FAKE_CLAUDE_ALWAYS_INVALID ? 'invalid' : 'valid');
  if (block && process.env.FAKE_CLAUDE_BRIDGE_CALLS) {
    const env = JSON.parse(mcpConfigFile.content).mcpServers.studio.env;
    for (const [tool, payload] of JSON.parse(process.env.FAKE_CLAUDE_BRIDGE_CALLS)) {
      const res = await fetch(`${env.MOTION_STUDIO_BRIDGE_URL}/api/bridge/${tool}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-motion-studio-bridge': tokenFile.content.trim() }, body: JSON.stringify(payload) });
      appendFileSync(process.env.FAKE_CLAUDE_BRIDGE_LOG, `${JSON.stringify({ tool, status: res.status, body: await res.json().catch(() => null) })}\n`);
    }
  }
  // Phase 3 of the single agent: the coordinator of a variant group.
  const groupBlock = (() => { const m = [...prompt.matchAll(/```motion-studio-group\n([\s\S]*?)\n```/g)].at(-1); return m ? JSON.parse(m[1]) : null; })();
  if (groupBlock) {
    const calls = JSON.parse((groupBlock.phase === 'report' ? process.env.FAKE_CLAUDE_GROUP_REPORT_CALLS : process.env.FAKE_CLAUDE_GROUP_CALLS) ?? '[]');
    const env = calls.length ? JSON.parse(mcpConfigFile.content).mcpServers.studio.env : null;
    for (const [tool, payload] of calls) {
      const res = await fetch(`${env.MOTION_STUDIO_BRIDGE_URL}/api/bridge/${tool}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-motion-studio-bridge': tokenFile.content.trim() }, body: JSON.stringify(payload) });
      appendFileSync(process.env.FAKE_CLAUDE_BRIDGE_LOG, `${JSON.stringify({ tool, phase: groupBlock.phase, status: res.status, body: await res.json().catch(() => null) })}\n`);
    }
  }
  // Localize turns (Phase 12): FAKE_CLAUDE_LOCALIZE_CALLS (first attempt) or FAKE_CLAUDE_LOCALIZE_FIX_CALLS (repair attempts),
  // `[[tool, args], …]`, called on the studio bridge like FAKE_CLAUDE_BRIDGE_CALLS and logged to FAKE_CLAUDE_BRIDGE_LOG.
  // FAKE_CLAUDE_LOCALIZE_WRITE=<path>: the agent first tries to write that file (the sandbox would refuse it).
  const localizeBlock = /```motion-studio-localize\n/.test(prompt);
  if (localizeBlock) {
    const fix = prompt.includes('still have problems');
    // The write comes first (fix round 1 M2: a file changed before the core resolves a font must still be reported).
    if (process.env.FAKE_CLAUDE_LOCALIZE_WRITE) { try { writeFileSync(process.env.FAKE_CLAUDE_LOCALIZE_WRITE, 'agent'); } catch { /* refused */ } }
    const calls = JSON.parse((fix ? process.env.FAKE_CLAUDE_LOCALIZE_FIX_CALLS : process.env.FAKE_CLAUDE_LOCALIZE_CALLS) ?? '[]');
    if (calls.length) {
      const env = JSON.parse(mcpConfigFile.content).mcpServers.studio.env;
      for (const [tool, payload] of calls) {
        const res = await fetch(`${env.MOTION_STUDIO_BRIDGE_URL}/api/bridge/${tool}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-motion-studio-bridge': tokenFile.content.trim() }, body: JSON.stringify(payload) });
        appendFileSync(process.env.FAKE_CLAUDE_BRIDGE_LOG, `${JSON.stringify({ tool, fix, status: res.status, body: await res.json().catch(() => null) })}\n`);
      }
    }
    // FAKE_CLAUDE_LOCALIZE_WAIT_FILE=<path>: the run holds until that file exists (a test changes the project meanwhile).
    if (process.env.FAKE_CLAUDE_LOCALIZE_WAIT_FILE) { while (!existsSync(process.env.FAKE_CLAUDE_LOCALIZE_WAIT_FILE)) await sleep(20); }
  }
  // An entry the agent makes at the top of its creative folder (final wave B6: the tripwire's documented trigger).
  if (block && process.env.FAKE_CLAUDE_STRAY_ROOT) mkdirSync(join(dirname(block.workDir.replace(/\/+$/, '')), process.env.FAKE_CLAUDE_STRAY_ROOT), { recursive: true });
  // Holds a creative turn until the file exists (a test runs something else meanwhile).
  if (block && process.env.FAKE_CLAUDE_WAIT_FILE_CREATIVE) { while (!existsSync(process.env.FAKE_CLAUDE_WAIT_FILE_CREATIVE)) await sleep(20); }
  if (block && scenario === 'render') render(false);
  if (scenario === 'render_touch' && block) { render(false); if (process.env.FAKE_CLAUDE_TOUCH) writeFileSync(process.env.FAKE_CLAUDE_TOUCH, 'modified'); if (process.env.FAKE_CLAUDE_GIT_INIT) spawnSync('git', ['init', '-q'], { cwd: process.env.FAKE_CLAUDE_GIT_INIT }); }
  const brandBlock = (() => { const m = prompt.match(/```motion-studio-brand\n([\s\S]*?)\n```/); return m ? JSON.parse(m[1]) : null; })();
  if (brandBlock && (scenario === 'brand' || scenario === 'render' || scenario.startsWith('brand_'))) {
    const kit = JSON.parse(readFileSync(brandBlock.kitFile, 'utf8'));
    const url = brandBlock.sources.find((s) => s.kind === 'website')?.url ?? 'https://acme.example';
    kit.colors.push({ id: 'arancio', name: 'Arancio', hex: '#FF7A45', role: 'accent', source: { kind: 'website', ref: url } });
    mkdirSync('assets/brand', { recursive: true });
    writeFileSync('assets/brand/logo.svg', '<svg xmlns="http://www.w3.org/2000/svg"/>');
    writeFileSync('assets/brand/unlisted.png', 'x');
    kit.logos.push({ id: 'logo', file: 'assets/brand/logo.svg', variant: 'primary', background: 'light', source: { kind: 'website', ref: url } });
    kit.logos.push({ id: 'ghost', file: 'assets/brand/ghost.svg', variant: 'icon', background: 'any', source: { kind: 'website', ref: url } });
    writeFileSync(brandBlock.kitFile, JSON.stringify(kit));
    writeFileSync(brandBlock.guidelinesFile, '# Linee guida\nTono energico.');
    writeFileSync(brandBlock.assetsListFile, JSON.stringify([{ file: 'brand/logo.svg', sourceUrl: `${url}/logo.svg`, description: 'Logo principale', tags: ['logo'] }, { file: '../evil' }]));
    writeFileSync(brandBlock.summaryFile, 'Palette arancio/blu, tono energico.');
    if (scenario === 'brand_many_dropped') {
      for (let i = 0; i < 25; i++) kit.logos.push({ id: `ghost-${i}`, file: `assets/brand/ghost-${i}.svg`, variant: 'icon', background: 'any', source: { kind: 'website', ref: url } });
      writeFileSync(brandBlock.kitFile, JSON.stringify(kit));
    }
    if (scenario === 'brand_outside_assets') {
      kit.logos.push({ id: 'progetto', file: 'project.json', variant: 'icon', background: 'any', source: { kind: 'website', ref: url } });
      kit.fonts.push({ id: 'ref-font', family: 'Ref', role: 'body', weights: [400], file: 'brand/guidelines.md', source: { kind: 'website', ref: url } });
      writeFileSync(brandBlock.kitFile, JSON.stringify(kit));
    }
    if (scenario === 'brand_mixed') {
      // Shapes a real agent produced on an empty kit: unknown enums, string notes, string weights.
      kit.colors.push({ id: 'blu-scuro', name: 'Blu scuro', hex: '#123456', role: 'brand', source: { kind: 'website', ref: url } });
      kit.colors[0] = { ...kit.colors[0], role: 'principale' };
      kit.fonts.push({ id: 'sans', family: 'Open Sans', role: 'body', weights: '400, 700', file: null, source: { kind: 'website', ref: url } });
      kit.fonts.push({ id: 'mono', family: 'Mono', role: 'code', weights: ['400'], file: null, source: { kind: 'website', ref: url } });
      kit.fonts.push({ id: 'serif', family: 'Serif', role: 'heading', weights: ['400', 700], file: null, source: { kind: 'website', ref: url } });
      kit.logos.push({ id: 'wordmark', file: 'assets/brand/logo.svg', variant: 'wordmark', background: 'light', source: { kind: 'website', ref: url } });
      kit.tone = 'Chiaro, amichevole e tecnico.';
      kit.dos = ['Usa esempi di codice reali', { text: 'Cita la community', source: { kind: 'image', ref: 'brand/sources/x.png' } }];
      kit.donts = [{ id: 'gergo', text: '', source: { kind: 'website', ref: url } }];
      writeFileSync(brandBlock.kitFile, JSON.stringify(kit));
    }
    if (scenario === 'brand_big_guidelines') writeFileSync(brandBlock.guidelinesFile, 'x'.repeat(200_001));
    if (scenario === 'brand_symlink_summary') { writeFileSync('outside-summary.md', 'SEGRETO'); spawnSync('rm', ['-f', brandBlock.summaryFile]); symlinkSync(join(process.cwd(), 'outside-summary.md'), brandBlock.summaryFile); }
  }
  if (brandBlock && scenario === 'brand_invalid') writeFileSync(brandBlock.kitFile, '{oops');
  if (describeBlockEarly() && process.env.FAKE_CLAUDE_SYMLINK_BRAND) {
    const outside = process.env.FAKE_CLAUDE_SYMLINK_BRAND;
    spawnSync('cp', ['-R', 'brand', outside]);
    writeFileSync(join(outside, 'brand-kit.json'), '{"tampered":true}');
    spawnSync('rm', ['-rf', 'brand']);
    symlinkSync(outside, 'brand');
  }
  if ((brandBlock || describeBlockEarly()) && process.env.FAKE_CLAUDE_TAMPER) {
    writeFileSync('brand/brand-kit.json', '{"tampered":true}');
    writeFileSync('assets/assets.json', '{"tampered":true}');
  }
  const describeBlock = (() => { const m = prompt.match(/```motion-studio-describe\n([\s\S]*?)\n```/); return m ? JSON.parse(m[1]) : null; })();
  if (describeBlock) {
    mkdirSync(dirname(describeBlock.outFile), { recursive: true });
    writeFileSync(describeBlock.outFile, JSON.stringify(describeBlock.files.map((f) => ({ file: f.replace(/^assets\//, ''), description: `Descrizione di ${f}`, tags: ['auto'] }))));
  }
  if ((brandBlock || describeBlockEarly()) && process.env.FAKE_CLAUDE_WAIT_FILE) { while (!existsSync(process.env.FAKE_CLAUDE_WAIT_FILE)) await sleep(20); }
  if (block && scenario === 'render_missing_once') render(!isFix);
  if (block && scenario === 'render_never') render(true);
  if (block && scenario === 'render_then_crash') render(false);
  if (scenario === 'crash' || scenario === 'render_then_crash') { process.stderr.write('boom: something failed\n'); process.exit(2); }
  out({ type: 'system', subtype: 'init', session_id: sessionId, model: 'fake-model' });
  if (scenario === 'garbage') process.stdout.write('this is not json\n');
  if (scenario === 'hang_ignore_term') { process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); return; }
  // Grandchildren share our stdio and process group; their pid is reported on stderr so tests can check they are killed.
  const grandchild = () => { const c = spawn('sleep', ['30'], { stdio: 'inherit' }); process.stderr.write(`grandchild-pid: ${c.pid}\n`); };
  if (scenario === 'hang') { grandchild(); setInterval(() => {}, 1000); return; }
  if (scenario === 'leak_fd') {
    // Leader exits after a successful result while a descendant keeps stdout/stderr open.
    grandchild();
    out({ type: 'result', subtype: 'success', is_error: false, result: 'done', session_id: sessionId, total_cost_usd: 0 });
    await sleep(50);
    process.exit(0);
  }
  if (scenario === 'tool') {
    out({ type: 'assistant', session_id: sessionId, message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_1', name: 'Bash', input: { command: 'ls' } }] } });
    out({ type: 'user', session_id: sessionId, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: 'a.txt' }] } });
  }
  if (scenario === 'error_result') {
    out({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'Usage limit reached', session_id: sessionId });
    process.exit(1);
  }
  if (scenario === 'usage_stream') {
    const usage = { input_tokens: 10, output_tokens: 40, cache_read_input_tokens: 1000, cache_creation_input_tokens: 200 };
    out({ type: 'assistant', session_id: sessionId, message: { id: 'msg_1', role: 'assistant', content: [{ type: 'thinking', thinking: '' }], usage } });
    out({ type: 'assistant', session_id: sessionId, message: { id: 'msg_1', role: 'assistant', content: [{ type: 'text', text: 'working' }], usage } });
  }
  const text = JSON.stringify({ type: 'assistant', session_id: sessionId, message: { role: 'assistant', content: [{ type: 'text', text: `echo: ${prompt}` }] } });
  process.stdout.write(text.slice(0, 10));
  await sleep(20);
  process.stdout.write(text.slice(10) + '\n');
  const runs = (() => {
    const f = process.env.FAKE_CLAUDE_USAGE_FILE;
    if (!f) return 1;
    let n = 0;
    try { n = JSON.parse(readFileSync(f, 'utf8')).runs; } catch { n = 0; }
    writeFileSync(f, JSON.stringify({ runs: n + 1 }));
    return n + 1;
  })();
  out({
    type: 'result', subtype: 'success', is_error: false, result: `echo: ${prompt}`, session_id: sessionId, duration_ms: 1234, num_turns: 1,
    total_cost_usd: 0.01 * runs,
    usage: { input_tokens: 10, output_tokens: 100, cache_read_input_tokens: 1000, cache_creation_input_tokens: 200 },
    modelUsage: { 'fake-model': { inputTokens: 10 * runs, outputTokens: 100 * runs, cacheReadInputTokens: 1000 * runs, cacheCreationInputTokens: 200 * runs, costUSD: 0.01 * runs } },
  });
  process.exit(0);
});

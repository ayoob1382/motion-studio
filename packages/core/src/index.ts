export * from './json-file.ts';
export * from './exec.ts';
export * from './keyed-mutex.ts';
export * from './git.ts';
export * from './app-config.ts';
export * from './i18n.ts';
export * from './workspace-store.ts';
export * from './doctor.ts';
export * from './formats/format-catalog.ts';
export * from './agent/runner.ts';
export * from './agent/acp-connection.ts';
export * from './agent/gemini-acp-runner.ts';
export * from './agent/claude-stream-parser.ts';
export * from './agent/claude-code-runner.ts';
export * from './jobs/job-queue.ts';
export * from './server/event-hub.ts';
export * from './server/app.ts';
export * from './creatives/creative-store.ts';
export * from './creatives/output-contract.ts';
export * from './creatives/prompt.ts';
export * from './media/media-tools.ts';
export * from './creatives/creative-turns.ts';
export * from './creatives/direct-edit.ts';
export * from './server/creative-routes.ts';
export * from './brand/brand-diff.ts';
export * from './brand/brand-store.ts';
export * from './library/library-store.ts';
export * from './library/upload.ts';
export * from './codebases.ts';
export * from './brand/brand-prompt.ts';
export * from './brand/brand-analysis.ts';
export * from './server/serve-file.ts';
export * from './server/brand-routes.ts';
export * from './server/library-routes.ts';
export * from './server/project-routes.ts';
export * from './agent/sandbox.ts';
export * from './agent/policy.ts';
export * from './secrets/vault.ts';
export * from './server/settings-routes.ts';
export * from './approvals/permissions-store.ts';
export * from './approvals/broker.ts';
export * from './agent/launcher.ts';
export * from './bridge/bridge.ts';
export * from './bridge/bridge-routes.ts';
export * from './providers/http.ts';
export * from './providers/files.ts';
export * from './providers/openai-images.ts';
export * from './providers/tts.ts';
export * from './providers/stock.ts';
export * from './providers/google-fonts.ts';
// Renderer (phase 10a, Task 4): the engine (system Chrome or Chrome for Testing; an injected provider is a test seam).
// Server phase 6: `renderComposition`, `RenderError` and `findFfmpeg` stay internal (the desktop app no longer imports the
// core); a render goes through the engine and the render jobs.
export {
  createRenderEngine, toRenderError, RENDER_TEMP_RE, RENDER_OWNER_FILE, DEFAULT_PARALLEL,
  type RenderEngine, type RenderEngineInfo, type RenderEngineOptions, type RenderResult, type RenderProgress, type RenderCompositionOptions,
} from './render/renderer.ts';
export {
  nativeLauncher, pageScale, pagePixels, layersAtScale, scaleFlags, seekExpression, evaluate, openCdpRenderPage, ALLOWED_EXTRA_FLAG_RE, ChromeProvider,
  type RenderErrorCode, type RenderFailure, type RenderFailureCode, type RuntimeErrorInfo, type ReadyInfo, type CaptureFormat, type RenderPage,
  type RawFrame, type OpenPageOptions, type ChromiumProvider, type ChromiumProviderFactory, type PageTimeouts, type ChromeProviderOptions,
} from './render/chromium-provider.ts';
export { CdpPipe, CdpError, waitForEvent, type CdpClient, type CdpEvent, type CdpSendOptions } from './render/cdp-pipe.ts';
export { interceptRequests, allowedPrefix, isAllowedRequest, networkLockdownFlags, DEAD_PROXY, type Interception } from './render/isolation.ts';
export { startWatchdog, scaledMemoryLimits, samplePidsMemory, pidsMemoryBytes, type Watchdog, type WatchdogLimits, type WatchdogTrip, type GroupMemory } from './render/watchdog.ts';
export { findSystemChrome, MIN_CHROME_MAJOR, type ChromeInstall } from './render/system-chrome.ts';
export { cftDownloadInfo, installCft, findInstalledCft, cftPlatform, CftError, CFT_ENDPOINT, type CftDownloadInfo, type CftPlatform } from './render/cft-download.ts';
export { checkVideotoolbox, type FfmpegInfo, type VideoEncoder } from './render/encode.ts';
// Render jobs and normalised media (phase 10a, Task 5a).
export { MediaNormalizer, mediaCacheDir, mediaFileName, pruneMediaCache, MEDIA_RECIPE_VERSION, clipScaleBound, videoNeeds, targetSize, type PrepareMediaOptions, type PreparedMedia, type MediaWarning, type PruneOptions } from './render/media-normalize.ts';
export { sweepProjectRenders, sweepRenderTempDirs } from './render/render-sweep.ts';
export { RenderJobService, renderJobKey, renderPlan, renderExtension, type RenderJobDeps, type RenderPlan } from './creatives/render-jobs.ts';
export { loadComposition, readCompositionFolder, CompositionFolderError, type CompositionFolder, type LoadedComposition } from './compositions/composition-files.ts';
export type { SessionMedia, SessionMediaFile } from './compositions/composition-server.ts';

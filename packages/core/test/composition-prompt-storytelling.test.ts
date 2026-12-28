import { describe, expect, it } from 'vitest';
import { VIDEO_STORYTELLING_SECTION } from '../src/creatives/prompt.ts';

describe('composition prompt: visual storytelling', () => {
  it('requires scene-by-scene semantic alignment instead of decorative filler', () => {
    const guidance = VIDEO_STORYTELLING_SECTION.join('\n');
    expect(guidance).toContain('Treat the brief as a story, not a collection of decorative shapes');
    expect(guidance).toContain('Every scene must communicate the specific idea being spoken or read at that moment');
    expect(guidance).toContain('do not use unrelated stock imagery, random circles or generic motion as filler');
  });

  it('requires intentional transitions, safe readable motion and frame review', () => {
    const guidance = VIDEO_STORYTELLING_SECTION.join('\n');
    expect(guidance).toContain('Make scene changes intentional');
    expect(guidance).toContain('avoid overlaps that obscure meaning, accidental clipping, off-screen elements');
    expect(guidance).toContain('Review representative frames at the start, middle and end of every scene with preview_frames');
  });

  it('ties requested voice-over and subtitles to real audio timing', () => {
    const guidance = VIDEO_STORYTELLING_SECTION.join('\n');
    expect(guidance).toContain('Do not invent a voice clip or claim synchronization without a real audio asset');
    expect(guidance).toContain('keep subtitle cues aligned to the voice timing');
  });
});

import { describe, expect, it } from 'vitest';
import { VIDEO_STORYTELLING_SECTION } from '../src/creatives/prompt.ts';

describe('composition prompt: visual storytelling', () => {
  it('requires phrase-to-visual semantic alignment instead of decorative filler', () => {
    const guidance = VIDEO_STORYTELLING_SECTION.join('\n');
    expect(guidance).toContain('Treat the brief as a story, not a collection of decorative shapes');
    expect(guidance).toContain('exact spoken phrase → visible entity/action → intended viewer inference');
    expect(guidance).toContain('Every scene and every important visual change must communicate the specific idea being spoken at that moment');
    expect(guidance).toContain('do not use unrelated stock imagery, random circles or generic motion as filler');
    expect(guidance).toContain('understood with audio muted and captions hidden');
  });

  it('requires intentional transitions, safe readable motion and frame review', () => {
    const guidance = VIDEO_STORYTELLING_SECTION.join('\n');
    expect(guidance).toContain('Make scene changes intentional');
    expect(guidance).toContain('Keep objects inside the frame and away from important text; avoid overlaps, clipping');
    expect(guidance).toContain('a still image with only pan/zoom is not a substitute');
  });

  it('ties requested voice-over and subtitles to real audio timing', () => {
    const guidance = VIDEO_STORYTELLING_SECTION.join('\n');
    expect(guidance).toContain('Do not invent a voice clip or claim synchronization without a real audio asset');
    expect(guidance).toContain('keep subtitle cues aligned to the voice timing');
    expect(guidance).toContain('record its actual start/end interval from the voice clip');
    expect(guidance).toContain('Do not divide one short sentence into several unrelated scenes merely to fill the duration');
  });
});

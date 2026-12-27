import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomTexts, seededRandom, transformInChunks } from '../helpers/chunking.js';
import LineBreaks, { type LineBreaksOptions } from '../../src/shared/line-breaks.js';

const convert = async (input: string, options: LineBreaksOptions, chunkSize: () => number): Promise<string> =>
    (await transformInChunks(new LineBreaks(options), Buffer.from(input), chunkSize)).toString();

describe('LineBreaks Tests', () => {
    const input = '\ra\r\r\nb\nc\r\n\n\rõ\r';

    for (const [name, options, expected] of [
        ['bare CR only', {}, '\r\na\r\n\r\nb\nc\r\n\n\r\nõ\r\n'],
        ['bare CR and bare LF', { lf: true }, '\r\na\r\n\r\nb\r\nc\r\n\r\n\r\nõ\r\n']
    ] as const) {
        it('should convert ' + name + ' at any chunk boundary', async () => {
            const length = Buffer.byteLength(input);
            assert.strictEqual(await convert(input, options, () => 1), expected);
            // in two chunks, split at every offset
            const outputs = Array.from({ length }, (_, i) => {
                const sizes = [i + 1, length];
                return convert(input, options, () => sizes.shift() as number);
            });
            (await Promise.all(outputs)).forEach(output => assert.strictEqual(output, expected));
        });

        it('should keep text without bare line breaks with ' + name, async () => {
            assert.strictEqual(await convert('a\r\nb', options, () => 2), 'a\r\nb');
            assert.strictEqual(await convert('', options, () => 1), '');
        });

        it('should match a pattern based reference for generated text with ' + name, async () => {
            const random = seededRandom(1977);
            const bare = 'lf' in options ? /\r\n|\r|\n/g : /\r\n|\r/g;
            const cases = randomTexts(random, ['a', 'word', '.', ' ', '\t', '\x00', '\r\n', '\n', '\r'], 500);
            const outputs = await Promise.all(cases.map(text => convert(text, options, () => 1 + random(6))));
            outputs.forEach((output, i) => assert.strictEqual(output, cases[i].replace(bare, '\r\n'), JSON.stringify(cases[i])));
        });
    }
});

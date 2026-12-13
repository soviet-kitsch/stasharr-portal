import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { ScenesQueryDto } from './scenes-query.dto';
import { PerformersQueryDto } from '../../performers/dto/performers-query.dto';

describe('Discovery filter query validation', () => {
  it('accepts scene popularity with an explicit catalog source', async () => {
    const dto = plainToInstance(ScenesQueryDto, {
      sort: 'POPULARITY',
      source: 'FANSDB',
    });

    expect(await validate(dto)).toEqual([]);
  });

  it('validates performer match modes independently of tag modes', async () => {
    for (const performerMode of ['AND', 'OR', undefined])
      expect(
        await validate(
          plainToInstance(ScenesQueryDto, { performerMode, tagMode: 'OR' }),
        ),
      ).toEqual([]);
    for (const performerMode of ['any', 'X', ['AND']])
      expect(
        (await validate(plainToInstance(ScenesQueryDto, { performerMode })))
          .length,
      ).toBeGreaterThan(0);
  });
  it('accepts comma and repeated performer values and trims them', async () => {
    const dto = plainToInstance(ScenesQueryDto, {
      performerIds: ['p-1, p-2', ' p-3 '],
    });
    expect(dto.performerIds).toEqual(['p-1', 'p-2', 'p-3']);
    expect(await validate(dto)).toEqual([]);
  });
  it('rejects oversized lists and non-string performer values', async () => {
    for (const performerIds of [Array(21).fill('p'), [12], ['x'.repeat(101)]]) {
      expect(
        (await validate(plainToInstance(ScenesQueryDto, { performerIds })))
          .length,
      ).toBeGreaterThan(0);
    }
  });
  it('accepts genuine popularity and a single trimmed studio, rejecting arrays', async () => {
    const dto = plainToInstance(PerformersQueryDto, {
      sort: 'POPULARITY',
      studioId: ' studio-1 ',
    });
    expect(dto.studioId).toBe('studio-1');
    expect(await validate(dto)).toEqual([]);
    expect(
      (
        await validate(
          plainToInstance(PerformersQueryDto, {
            studioId: ['studio-1', 'studio-2'],
          }),
        )
      ).length,
    ).toBeGreaterThan(0);
  });

  it('accepts a bounded opaque cursor and coerces retryFailed', async () => {
    for (const [value, expected] of [
      ['true', true],
      ['1', true],
      [true, true],
      ['false', false],
      ['0', false],
      [false, false],
    ] as const) {
      const dto = plainToInstance(ScenesQueryDto, {
        cursor: 'abc-DEF_123',
        retryFailed: value,
      });
      expect(dto.cursor).toBe('abc-DEF_123');
      expect(dto.retryFailed).toBe(expected);
      expect(await validate(dto)).toEqual([]);
    }

    expect(
      plainToInstance(ScenesQueryDto, { retryFailed: '' }).retryFailed,
    ).toBeUndefined();
  });

  it('rejects an oversized cursor and a non-boolean retryFailed', async () => {
    for (const value of [
      { cursor: 'x'.repeat(257) },
      { cursor: ['a', 'b'] },
      { retryFailed: 'maybe' },
      { retryFailed: ['true'] },
    ]) {
      expect(
        (await validate(plainToInstance(ScenesQueryDto, value))).length,
      ).toBeGreaterThan(0);
    }
  });
});

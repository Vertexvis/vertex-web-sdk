import { Token } from '../token';

describe('Token', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('Token.create', () => {
    it('sets expiresAt from expiresIn seconds', () => {
      const token = Token.create('test-token', 120);

      expect(token.token).toBe('test-token');
      expect(token.expiresIn).toBe(120);
      expect(token.expiresAt).toEqual(new Date('2026-01-01T00:02:00.000Z'));
    });
  });

  describe('Token.prototype.hasExpired', () => {
    it('returns false until current time passes expiresAt', () => {
      const token = Token.create('test-token', 60);

      expect(token.hasExpired()).toBe(false);

      vi.advanceTimersByTime(60_000);
      expect(token.hasExpired()).toBe(false);

      vi.advanceTimersByTime(1);
      expect(token.hasExpired()).toBe(true);
    });
  });

  describe('Token.prototype.remainingTimeInMs', () => {
    it('subtracts the refresh offset in seconds from remaining time', () => {
      const token = Token.create('test-token', 120);

      expect(token.remainingTimeInMs(30)).toBe(90_000);

      vi.advanceTimersByTime(15_000);
      expect(token.remainingTimeInMs(30)).toBe(75_000);
    });

    it('returns zero or negative when refresh offset makes scheduled time immediate', () => {
      const token = Token.create('test-token', 30);

      expect(token.remainingTimeInMs(30)).toBe(0);
      expect(token.remainingTimeInMs(45)).toBe(-15_000);
    });
  });
});

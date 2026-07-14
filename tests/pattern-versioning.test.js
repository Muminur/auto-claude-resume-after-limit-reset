const fs = require('fs');
const os = require('os');

jest.mock('fs');
jest.mock('os');

os.homedir = jest.fn().mockReturnValue('/home/testuser');

describe('Rate Limit Pattern Versioning', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    os.homedir.mockReturnValue('/home/testuser');
  });

  describe('loadPatterns', () => {
    const { loadPatterns, matchesRateLimitPattern, DEFAULT_PATTERNS } = require('../src/modules/pattern-matcher');

    it('should load custom patterns from config', () => {
      const config = {
        detection: {
          patternVersion: '1.0.0',
          patterns: ['custom rate limit (\\d+)']
        }
      };

      const patterns = loadPatterns(config);

      expect(patterns.length).toBe(1);
      expect(patterns[0]).toBeInstanceOf(RegExp);
    });

    it('should match using custom pattern from config', () => {
      const config = {
        detection: {
          patternVersion: '1.0.0',
          patterns: ['custom rate limit (\\d+)']
        }
      };

      const patterns = loadPatterns(config);
      const result = matchesRateLimitPattern('custom rate limit 42', patterns);

      expect(result).toBe(true);
    });

    it('should fall back to hardcoded patterns when config missing', () => {
      const patterns = loadPatterns({});

      expect(patterns.length).toBe(DEFAULT_PATTERNS.length);
      expect(patterns.length).toBeGreaterThan(0);
    });

    it('should fall back to hardcoded patterns when config patterns invalid', () => {
      const config = {
        detection: {
          patterns: ['[invalid regex']
        }
      };

      const patterns = loadPatterns(config);

      // Should fall back to defaults since regex is invalid
      expect(patterns.length).toBe(DEFAULT_PATTERNS.length);
    });

    it('should match standard rate limit messages with default patterns', () => {
      const patterns = loadPatterns({});

      expect(matchesRateLimitPattern("You've hit your usage limit resets 7pm (UTC)", patterns)).toBe(true);
      expect(matchesRateLimitPattern("You've hit your org's monthly usage limit", patterns)).toBe(true);
      expect(matchesRateLimitPattern("Rate limit exceeded", patterns)).toBe(true);
      expect(matchesRateLimitPattern("too many requests", patterns)).toBe(true);
    });

    it('should not match non-rate-limit messages', () => {
      const patterns = loadPatterns({});

      expect(matchesRateLimitPattern("Hello world", patterns)).toBe(false);
      expect(matchesRateLimitPattern("Fix the rate limit hook code", patterns)).toBe(false);
    });

    // 2026-07-14 incident corpus: "session limit" / "weekly limit" phrasing and
    // minutes-bearing reset times were missed. See docs/plans/2026-07-14-session-limit-miss-fix-plan.md
    describe('session-limit incident corpus (2026-07-14)', () => {
      const patterns = loadPatterns({});

      it('matches bare "session limit" phrasing via the alternation (no resets clause)', () => {
        // Isolates the alternation fix: no resets tail present to match on its own.
        const text = "You've hit your " + 'session limit';
        expect(matchesRateLimitPattern(text, patterns)).toBe(true);
      });

      it('matches bare "weekly limit" phrasing via the alternation (no resets clause)', () => {
        const text = "You've hit your " + 'weekly limit';
        expect(matchesRateLimitPattern(text, patterns)).toBe(true);
      });

      it('matches the genuine session-limit sentence with minutes in the reset time', () => {
        const text = "You've hit your session limit" + ' · resets 5:30pm (Asia/Dhaka)';
        expect(matchesRateLimitPattern(text, patterns)).toBe(true);
      });

      it('matches the weekly-limit variant sentence', () => {
        const text = "You've hit your weekly limit" + ' · resets 10am (Asia/Dhaka)';
        expect(matchesRateLimitPattern(text, patterns)).toBe(true);
      });

      it('matches the curly-apostrophe session-limit variant', () => {
        const text = 'You’ve hit your session limit' + ' · resets 5:30pm (Asia/Dhaka)';
        expect(matchesRateLimitPattern(text, patterns)).toBe(true);
      });

      it('matches a minutes-bearing resets clause on its own (standalone resets pattern)', () => {
        // Isolates the resets-regex fix: no "You've hit your limit" prefix present.
        expect(matchesRateLimitPattern('resets 5:30pm (Asia/Dhaka)', patterns)).toBe(true);
      });

      it('does not match unrelated "limit" prose', () => {
        expect(matchesRateLimitPattern('The limit is 5 requests per hour', patterns)).toBe(false);
      });

      it('does not match "hit your stride"', () => {
        expect(matchesRateLimitPattern("You've hit your stride", patterns)).toBe(false);
      });
    });
  });
});

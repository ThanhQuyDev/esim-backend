import { normalizeFaqUrls } from './faq-urls';

// vande-0612 #040: one question, several pages.
describe('normalizeFaqUrls', () => {
  it('should keep every page, trimmed and without repeats', () => {
    expect(normalizeFaqUrls([' /', '/esim-nhat-ban', '/', ''])).toEqual({
      urls: ['/', '/esim-nhat-ban'],
      url: '/',
    });
  });

  it('should turn a single url from an older client into a list of one', () => {
    expect(normalizeFaqUrls(undefined, '/blog/x')).toEqual({
      urls: ['/blog/x'],
      url: '/blog/x',
    });
  });

  it('should prefer the list when both are sent', () => {
    expect(normalizeFaqUrls(['/a', '/b'], '/c')).toEqual({
      urls: ['/a', '/b'],
      url: '/a',
    });
  });

  it('should clear the pages for an empty list or an empty url', () => {
    expect(normalizeFaqUrls([])).toEqual({ urls: [], url: null });
    expect(normalizeFaqUrls(undefined, '')).toEqual({ urls: [], url: null });
  });

  it('should leave the pages alone when neither is sent', () => {
    expect(normalizeFaqUrls(undefined, undefined)).toBeUndefined();
  });
});

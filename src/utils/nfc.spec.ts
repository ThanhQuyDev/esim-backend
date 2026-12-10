import { NfcQueryPipe, deepNfc, searchTerm } from './nfc';

// vande-0612 #032: "Mông Cổ" typed with combining marks, or with a space at
// the end, found nothing.
const nfd = 'Mông Cổ'.normalize('NFD');

describe('nfc search helpers', () => {
  it('should turn combining marks into the stored form', () => {
    expect(nfd).not.toBe('Mông Cổ');
    expect(searchTerm(nfd)).toBe('Mông Cổ');
  });

  it('should drop spaces at the ends and doubles inside', () => {
    expect(searchTerm('  mông   cổ ')).toBe('mông cổ');
  });

  it('should reach strings inside query objects and arrays', () => {
    expect(deepNfc({ filters: { search: nfd }, list: [nfd], n: 1 })).toEqual({
      filters: { search: 'Mông Cổ' },
      list: ['Mông Cổ'],
      n: 1,
    });
  });

  it('should normalize the query only, never a body (passwords stay as typed)', () => {
    const pipe = new NfcQueryPipe();
    expect(pipe.transform({ filters: nfd }, { type: 'query' })).toEqual({
      filters: 'Mông Cổ',
    });
    expect(pipe.transform({ password: nfd }, { type: 'body' })).toEqual({
      password: nfd,
    });
  });
});

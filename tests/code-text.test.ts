import { describe, expect, it } from 'vitest';
import { codeFormatDefault, egressSafe, renderBrief, renderSearch, renderUsages, renderValue } from '../src/code/code-text.js';

const LONG_NAME = 'CredentialGrantAccessSharingStatusChangeNotificationBehaviour';
const LONG_PATH = 'api/modules/credentials/controllers/CredentialGrantAccessSharingController.php';

describe('egressSafe', () => {
  it('cuts a long identifier so the encoded-payload heuristic does not fire', () => {
    const text = egressSafe(`behaviour ${LONG_NAME} attached`);
    expect(text).not.toMatch(/[A-Za-z0-9+/]{50,}/);
    // Both ends survive: the cut is in the middle, not a truncation.
    expect(text.startsWith('behaviour CredentialGrantAccess')).toBe(true);
    expect(text).toContain('…');
  });

  it('cuts a long path at a slash, so the file name stays greppable', () => {
    const text = egressSafe(LONG_PATH);
    expect(text).not.toMatch(/[A-Za-z0-9+/]{50,}/);
    expect(text.endsWith('CredentialGrantAccessSharingController.php')).toBe(true);
    expect(text.indexOf('…')).toBeGreaterThan(0);
  });

  it('leaves ordinary text and short names untouched', () => {
    const plain = 'Workspace.ownerId — common/models/Workspace.php:42 (typed)';
    expect(egressSafe(plain)).toBe(plain);
  });

  it('keeps cutting until no run is left, however long the token is', () => {
    const huge = 'x'.repeat(400);
    expect(egressSafe(huge)).not.toMatch(/[A-Za-z0-9+/]{50,}/);
  });
});

describe('text face', () => {
  it('the status line is one line with the index share and the lsp mode', () => {
    const line = renderBrief({ symbols: 10, percent: 40, pending: 6, lsp: 'on-demand', rules: 3 });
    expect(line).not.toContain('\n');
    expect(line).toContain('40%');
    expect(line).toContain('lsp on-demand');
  });

  it('a map answer reads as a contract, groups and samples, without json punctuation', () => {
    const text = renderUsages({
      mode: 'members',
      contract: 'Полная карта: 2 групп, 7 мест (+1 в тестах).',
      groups: [
        {
          id: 'write',
          title: 'запись',
          places: 4,
          methods: 3,
          zones: [{ zone: 'api/modules/credentials', places: 4, typed: 2, via: 1, samples: ['Ledger::save — services/Ledger.php:12 (typed)'] }],
        },
        { id: 'read', title: 'чтение прочее', places: 3, methods: 2, zones: [], omittedZones: { zones: 1, places: 3 } },
      ],
      other: { total: 2, note: 'вероятно другая сущность', zones: [{ zone: 'common/io', places: 2 }] },
      outOfScope: ['хуки жизненного цикла модели'],
    });
    expect(text).toContain('Полная карта: 2 групп, 7 мест');
    expect(text).toContain('write');
    expect(text).toContain('Ledger::save — services/Ledger.php:12 (typed)');
    expect(text).toContain('group:"read@<zone>"');
    expect(text).not.toContain('{"');
  });

  it('a hit line carries the text that matched', () => {
    const text = renderSearch({ hits: [{ qualifiedName: 'Mailer::send', file: 'services/Mailer.php', line: 12, snippet: '$this->guard->allow($user)' }] });
    expect(text).toContain('Mailer::send — services/Mailer.php:12');
    expect(text).toContain('$this->guard->allow($user)');
  });

  it('a record renders as key: value lines, an array as items', () => {
    expect(renderValue({ a: 1, b: ['x', 'y'] })).toEqual(['a: 1', 'b:', '  - x', '  - y']);
  });
});

describe('CODE_FORMAT_DEFAULT', () => {
  const saved = process.env.CODE_FORMAT_DEFAULT;
  const set = (value: string | undefined) => {
    if (value === undefined) delete process.env.CODE_FORMAT_DEFAULT;
    else process.env.CODE_FORMAT_DEFAULT = value;
  };

  it('answers text when nothing is set, and json when the variable says so', () => {
    set(undefined);
    expect(codeFormatDefault()).toBe('text');
    set('json');
    expect(codeFormatDefault()).toBe('json');
  });

  it('treats a misspelled or empty value as text, and ignores case and spaces', () => {
    set('');
    expect(codeFormatDefault()).toBe('text');
    set('JSON ');
    expect(codeFormatDefault()).toBe('json');
    set('yaml');
    expect(codeFormatDefault()).toBe('text');
  });

  it('leaves the environment as it found it', () => {
    set(saved);
    expect(saved === undefined ? process.env.CODE_FORMAT_DEFAULT === undefined : true).toBe(true);
  });
});

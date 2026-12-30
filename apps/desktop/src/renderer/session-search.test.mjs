import assert from 'node:assert/strict';
import test from 'node:test';
import { installTestDom } from './test-support/test-dom.mjs';

installTestDom(null, {
  html: '<!doctype html><html><body></body></html>',
  jsdom: { url: 'https://mixdog.test/' },
  expose: ['navigator'],
});

const { mergeSessionContentMatches } = await import('./session-search.ts');

test('content hits follow title matches in rank order; a title match keeps the place of its own hit', () => {
  const sessions = [session('a'), session('b'), session('c'), session('d', { classification: 'agent' }), session('e')];
  const rows = mergeSessionContentMatches(
    sessions,
    [sessions[1]],
    [
      { sessionId: 'c', rank: 0.9, snippet: 'see c' },
      { sessionId: 'b', rank: 0.8, snippet: 'see b', position: 'p-b' },
      { sessionId: 'b', rank: 0.75, snippet: 'lower', position: 'p-low' },
      { sessionId: 'missing', rank: 0.7, snippet: 'x' },
      { sessionId: 'd', rank: 0.6, snippet: 'y' },
      { sessionId: 'a', rank: 0.5, snippet: 'see a' },
      { sessionId: 'c', rank: 0.4, snippet: 'again' },
    ]
  );

  assert.deepEqual(
    rows.map(({ session: { id }, snippet, position }) => [id, snippet, position]),
    [
      ['b', 'see b', 'p-b'],
      ['c', 'see c', undefined],
      ['a', 'see a', undefined],
    ]
  );
});

const { sessionSearchResults } = await import('./session-search.ts');

function session(id, fields = {}) {
  return {
    id,
    title: `Session ${id}`,
    preview: '',
    updatedAt: 0,
    messageCount: 1,
    cwd: '',
    classification: 'task',
    projectPath: null,
    ...fields,
  };
}

test('a query matches titles, folders and models case-insensitively with archived sessions last', () => {
  const sessions = [
    session('title', { title: 'Fix Login bug', activityAt: 1 }),
    session('folder', { cwd: 'C:\\Project\\login-service', activityAt: 2 }),
    session('model', { model: 'login-model', activityAt: 3 }),
    session('archived', { title: 'Login cleanup', activityAt: 9, archived: true }),
    session('other', { title: 'Unrelated', activityAt: 10 }),
  ];

  assert.deepEqual(
    sessionSearchResults(sessions, 'LOGIN').map(({ id }) => id),
    ['model', 'folder', 'title', 'archived']
  );
});

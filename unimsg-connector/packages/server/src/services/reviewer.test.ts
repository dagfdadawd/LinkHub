import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { UserStore } from './users';

test('评审卷口令预检不登录、不修改旧口令，拒绝多用户卷', () => {
  const store = new UserStore({ persist:false });
  const password = randomBytes(16).toString('hex');
  assert.equal(store.matchesReviewerPassword(password),false);
  const result = store.register({ username:'reviewer', password });
  const before = store.countSessions(result.user.id);
  assert.equal(store.matchesReviewerPassword(randomBytes(16).toString('hex')),false);
  assert.equal(store.matchesReviewerPassword(password),true);
  assert.equal(store.countSessions(result.user.id),before);
  store.register({ username:'other', password:randomBytes(16).toString('hex') });
  assert.equal(store.matchesReviewerPassword(password),false);
});

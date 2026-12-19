import assert from "node:assert/strict";
import test from "node:test";
import { evaluateGuardianSourceFreshness, type GuardianSource } from "../dist/registry.js";
const NOW = new Date("2026-08-09T12:00:00.000Z");
const BASE_SOURCE: GuardianSource = {
  id: "src-test-pricing", authority: "official-provider", url: "https://provider.example/docs/pricing",
  claimScope: "test pricing and quota evidence", checkedAt: "2026-08-09T11:00:00.000Z",
  nextRefreshAt: "2026-08-10T11:00:00.000Z", confidence: "high",
};
function withSource(overrides: Partial<GuardianSource> = {}): GuardianSource { return { ...BASE_SOURCE, ...overrides }; }
test("source freshness accepts current evidence with or without a Discovery receipt", () => {
  const discovery = withSource({ id: "src-test-discovery", discoveryRevision: "20260809", sha256: "a".repeat(64) });
  const result = evaluateGuardianSourceFreshness([BASE_SOURCE.id, discovery.id], [BASE_SOURCE, discovery], NOW);
  assert.equal(result.state, "current"); assert.equal(result.sources.length, 2);
  assert.equal(result.sources[1]?.discoveryRevision, "20260809"); assert.equal(result.sources[1]?.sha256, "a".repeat(64));
  assert.equal(result.sources[0]?.refreshWindowMs, 24 * 60 * 60 * 1000);
  const publicEvidence = withSource({ id: "src-test-public", contentSha256: "b".repeat(64), httpStatus: 200, contentType: "text/html; charset=utf-8", retrievedUrl: "https://provider.example/docs/pricing", verificationMethod: "automated-scope-match", verificationNote: "HTTP 200 and scope terms matched" });
  const publicResult = evaluateGuardianSourceFreshness([publicEvidence.id], [publicEvidence], NOW);
  assert.equal(publicResult.state, "current");
  assert.equal(publicResult.sources[0]?.contentSha256, "b".repeat(64));
  assert.equal(publicResult.sources[0]?.httpStatus, 200);
});
test("source freshness marks evidence stale at its refresh boundary", () => {
  const stale = withSource({ nextRefreshAt: NOW.toISOString() });
  const result = evaluateGuardianSourceFreshness([stale.id], [stale], NOW);
  assert.equal(result.state, "stale"); assert.equal(result.sources[0]?.state, "stale");
});
test("source freshness marks unknown confidence, future checks and malformed receipts unknown", () => {
  const a = withSource({ id: "src-unknown-confidence", confidence: "unknown" });
  const b = withSource({ id: "src-future-check", checkedAt: "2026-08-10T00:00:00.000Z" });
  const c = withSource({ id: "src-bad-receipt", discoveryRevision: "not-a-revision", sha256: "bad" });
  const d = withSource({ id: "src-incomplete-content-receipt", contentSha256: "not-a-hash", httpStatus: 200 });
  const result = evaluateGuardianSourceFreshness([a.id,b.id,c.id,d.id], [a,b,c,d], NOW);
  assert.equal(result.state, "unknown"); assert.ok(result.sources.every(source => source.state === "unknown"));
});
test("source freshness distinguishes missing evidence and prioritizes missing over other states", () => {
  const a = withSource({ id: "src-stale", nextRefreshAt: NOW.toISOString() });
  const b = withSource({ id: "src-unknown", confidence: "unknown" });
  const result = evaluateGuardianSourceFreshness([a.id,b.id,"src-not-registered"], [a,b], NOW);
  assert.equal(result.state, "missing"); assert.deepEqual(result.sources.map(source => source.state), ["stale","unknown","missing"]);
  assert.equal(evaluateGuardianSourceFreshness([], [], NOW).state, "missing");
});

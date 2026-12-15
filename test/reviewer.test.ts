import assert from "node:assert/strict";
import { it } from "node:test";
import { parseReviewOutput } from "../src/reviewer.ts";

const pass = { verdict: "PASS", summary: "OK", findings: [], requiredChanges: [] };
const finding = { severity: "high", issue: "Broken result", recommendation: "Fix it" };

it("accepts a single raw or fenced verdict", () => {
	assert.deepEqual(parseReviewOutput(JSON.stringify(pass)), pass);
	assert.deepEqual(parseReviewOutput('```json\n' + JSON.stringify(pass) + '\n```'), pass);
});

it("rejects high severity findings and required changes despite a PASS", () => {
	for (const fields of [{ requiredChanges: ["fix"] }, { findings: [finding] }, { findings: [{ ...finding, severity: "critical " }] }]) {
		assert.equal(parseReviewOutput(JSON.stringify({ ...pass, ...fields }))?.verdict, "REJECT");
	}
});

it("does not accept malformed, partial or conflicting verdicts", () => {
	for (const raw of ["no result", '{"verdict":"PASS"}', JSON.stringify(pass) + ' REJECT', JSON.stringify({ ...pass, findings: [{ ...finding, severity: "unknown" }] }), JSON.stringify({ ...pass, findings: [{ ...finding, recommendation: "" }] })]) {
		assert.equal(parseReviewOutput(raw), undefined);
	}
});

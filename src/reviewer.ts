interface Finding {
	severity: string;
	issue: string;
	recommendation: string;
	location?: string;
}

interface Review {
	verdict: "PASS" | "REJECT";
	summary: string;
	findings: Finding[];
	requiredChanges: string[];
}

const nonempty = (value: unknown): value is string => typeof value === "string" && !!value.trim();

/** Accept a single JSON verdict, optionally fenced. Never extract a PASS from a partial reply. */
export function parseReviewOutput(text: string): Review | undefined {
	const fenced = text.trim().match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
	let review: Record<string, unknown>;
	try { review = JSON.parse(fenced?.[1] ?? text); } catch { return; }
	if (!review || (review.verdict !== "PASS" && review.verdict !== "REJECT") || !nonempty(review.summary) ||
		!Array.isArray(review.findings) || !Array.isArray(review.requiredChanges) || !review.requiredChanges.every(nonempty)) return;

	const findings: Finding[] = [];
	for (const item of review.findings) {
		if (!item || !nonempty(item.severity) || !nonempty(item.issue) || !nonempty(item.recommendation)) return;
		const severity = item.severity.trim().toLowerCase();
		if (!["critical", "high", "medium", "low"].includes(severity)) return;
		findings.push({ severity, issue: item.issue, recommendation: item.recommendation, location: nonempty(item.location) ? item.location : undefined });
	}
	const blocking = review.requiredChanges.length > 0 || findings.some(f => f.severity === "critical" || f.severity === "high");
	return { verdict: blocking ? "REJECT" : review.verdict, summary: review.summary, findings, requiredChanges: review.requiredChanges };
}

/**
 * Best-effort Invoice Ninja drafts and Paperless push.
 * Never throws: ledger writes must not fail because a downstream hook did.
 */
async function quietly(run: () => Promise<unknown>) {
	try {
		await run();
	} catch {
		/* downstream failures are visible in their own delivery logs */
	}
}

export function afterClaims(ownerId: string, claimIds: string[]) {
	return quietly(async () => {
		const { afterClaimsCreated } = await import(
			"#/features/automation/invoice-ninja.server"
		);
		await afterClaimsCreated(ownerId, claimIds);
	});
}

export function afterDocument(ownerId: string, documentId: string) {
	return quietly(async () => {
		const { afterDocumentStored } = await import(
			"#/features/automation/paperless.server"
		);
		await afterDocumentStored(ownerId, documentId);
	});
}

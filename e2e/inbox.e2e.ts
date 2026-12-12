import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import pg from "pg";

// These authenticated mutations run only in the explicitly seeded local demo.
test("inbox ranges, filtered bulk assignment and individual detail refresh", async ({
	page,
	context,
	baseURL,
}) => {
	test.skip(
		process.env.LEDGERCATCH_DEMO !== "true",
		"Requires the isolated synthetic demo",
	);
	test.setTimeout(120_000);
	expect(baseURL).toBe("http://127.0.0.1:4300");
	const database = new URL(process.env.DATABASE_URL ?? "");
	expect([
		database.hostname,
		database.port,
		database.pathname,
		database.username,
	]).toEqual(["127.0.0.1", "55432", "/ledgercatch_demo", "demo"]);
	const mailpit = process.env.E2E_MAILPIT_URL ?? "http://127.0.0.1:58025";
	expect(new URL(mailpit).hostname).toBe("127.0.0.1");
	const pool = new pg.Pool({ connectionString: database.toString() });
	const fixtureIds: string[] = [];
	const errors: string[] = [];
	page.on("pageerror", (error) => errors.push(error.message));
	await context.route("**/*", (route) =>
		new URL(route.request().url()).hostname === "127.0.0.1"
			? route.continue()
			: route.abort(),
	);
	const equipment = "00000000-0000-4000-8000-000000000010";
	const materials = "00000000-0000-4000-8000-000000000012";
	const studio = "00000000-0000-4000-8000-000000000002";
	const checked = () =>
		page.locator('input[aria-label^="Select order "]:checked');
	const boxes = () => page.getByRole("checkbox", { name: /^Select order / });
	try {
		const stamp = Date.now();
		for (const [index, title] of [
			"ESP32 module alpha",
			"ESP32 module beta",
			"Passive components",
			"Foreign ESP32 module",
		].entries()) {
			const owner = index === 3 ? "demo-other" : "demo-owner";
			const id = randomUUID();
			fixtureIds.push(id);
			await pool.query(
				`insert into orders (id,owner_id,source,external_order_id,merchant_name,items_text,currency,total_minor,order_date,review_state) values ($1,$2,'aliexpress',$3,'Synthetic inbox test',$4,'USD',$5,'2026-10-01','inbox')`,
				[id, owner, `${stamp}${index}`, title, 20000 + index],
			);
			await pool.query(
				"insert into order_items (order_id,position,title,quantity,total_minor) values ($1,0,$2,1,$3)",
				[id, title, 20000 + index],
			);
		}
		await page.setViewportSize({ width: 1440, height: 1000 });
		const beforeMail = (await (
			await fetch(`${mailpit}/api/v1/messages`)
		).json()) as { messages: { ID: string }[] };
		const oldMail = new Set(beforeMail.messages.map((m) => m.ID));
		const signIn = await context.request.post(
			`${baseURL}/api/auth/sign-in/magic-link`,
			{
				headers: { Origin: baseURL as string },
				data: { email: "demo@example.test", callbackURL: "/app" },
			},
		);
		expect(signIn.ok()).toBe(true);
		let link = "";
		await expect
			.poll(
				async () => {
					const list = (await (
						await fetch(`${mailpit}/api/v1/messages`)
					).json()) as { messages: { ID: string }[] };
					for (const message of list.messages.filter(
						(m) => !oldMail.has(m.ID),
					)) {
						const detail = (await (
							await fetch(`${mailpit}/api/v1/message/${message.ID}`)
						).json()) as { Text: string };
						const match = detail.Text.match(
							/http:\/\/127\.0\.0\.1:4300\/api\/auth\/magic-link\/verify[^\s<>]+/,
						);
						if (match) link = match[0];
					}
					return Boolean(link);
				},
				{ timeout: 15_000 },
			)
			.toBe(true);
		expect((await context.request.get(link)).ok()).toBe(true);
		await page.goto("/app");
		await expect(boxes()).toHaveCount(9);

		await boxes().nth(1).click();
		await boxes()
			.nth(4)
			.click({ modifiers: ["Shift"] });
		await expect(checked()).toHaveCount(4);
		await expect(
			page.getByRole("option", { selected: true }).filter({ has: boxes() }),
		).toHaveCount(4);
		await page.getByRole("button", { name: "Clear selection" }).click();
		await boxes().nth(4).click();
		await boxes()
			.nth(1)
			.click({ modifiers: ["Shift"] });
		await expect(checked()).toHaveCount(4);
		await boxes()
			.nth(2)
			.click({ modifiers: ["Shift"] });
		await expect(checked()).toHaveCount(1);
		await expect(page).toHaveURL(`${baseURL}/app`);

		const confirmReview = async () => {
			await page
				.getByRole("button", { name: "Apply reviewed changes" })
				.click();
			await expect(
				page.getByRole("dialog", { name: "Review changes" }),
			).toBeHidden();
		};

		// Text matches item titles and cannot select an order belonging to another owner.
		await page.getByRole("searchbox", { name: "Search inbox" }).fill("ESP32");
		await expect(boxes()).toHaveCount(2);
		await expect(checked()).toHaveCount(0);
		await page.getByRole("button", { name: "Select all shown" }).click();
		await expect(checked()).toHaveCount(2);
		await page
			.getByRole("combobox", { name: "Assign selected to category" })
			.selectOption(equipment);
		await confirmReview();
		await expect
			.poll(async () =>
				(
					await pool.query(
						"select category_id from orders where owner_id='demo-owner' and id=any($1)",
						[fixtureIds.slice(0, 2)],
					)
				).rows.map((r) => r.category_id),
			)
			.toEqual([equipment, equipment]);
		await page
			.getByRole("combobox", { name: "Assign selected to entity" })
			.selectOption(studio);
		await confirmReview();
		await expect
			.poll(async () =>
				(
					await pool.query(
						"select entity_id from orders where owner_id='demo-owner' and id=any($1)",
						[fixtureIds.slice(0, 2)],
					)
				).rows.map((r) => r.entity_id),
			)
			.toEqual([studio, studio]);
		expect(
			(
				await pool.query(
					"select category_id,entity_id from orders where id=any($1)",
					[fixtureIds.slice(2)],
				)
			).rows,
		).toEqual([
			{ category_id: null, entity_id: null },
			{ category_id: null, entity_id: null },
		]);
		if (process.env.E2E_SCREENSHOT_DIR) {
			mkdirSync(process.env.E2E_SCREENSHOT_DIR, { recursive: true });
			await page.screenshot({
				path: join(
					process.env.E2E_SCREENSHOT_DIR,
					"inbox-filtered-selection.png",
				),
				fullPage: true,
			});
		}
		await page
			.getByRole("combobox", { name: "Assign selected to category" })
			.selectOption("none");
		await confirmReview();
		await expect
			.poll(async () =>
				(
					await pool.query(
						"select category_id from orders where owner_id='demo-owner' and id=any($1)",
						[fixtureIds.slice(0, 2)],
					)
				).rows.map((r) => r.category_id),
			)
			.toEqual([null, null]);

		await page
			.getByRole("combobox", { name: "Filter inbox by entity" })
			.selectOption("unassigned");
		await expect(
			page.getByText("No matching inbox orders", { exact: true }),
		).toBeVisible();
		await expect(checked()).toHaveCount(0);
		await page
			.getByRole("combobox", { name: "Filter inbox by entity" })
			.selectOption(studio);
		await expect(boxes()).toHaveCount(2);
		await page
			.getByRole("combobox", { name: "Filter inbox by store" })
			.selectOption("amazon");
		await expect(boxes()).toHaveCount(0);
		await page
			.getByRole("combobox", { name: "Filter inbox by store" })
			.selectOption("aliexpress");
		await page.getByRole("checkbox", { name: "Missing invoice" }).check();
		await expect(boxes()).toHaveCount(2);

		// Touch interaction stays in the inbox; assignment persists after reload.
		await page.setViewportSize({ width: 390, height: 844 });
		await boxes().first().click();
		await boxes().last().click();
		await expect(checked()).toHaveCount(2);
		await page
			.getByRole("combobox", { name: "Assign selected to category" })
			.selectOption(materials);
		await confirmReview();
		await expect
			.poll(async () =>
				(
					await pool.query(
						"select category_id from orders where owner_id='demo-owner' and id=any($1)",
						[fixtureIds.slice(0, 2)],
					)
				).rows.map((r) => r.category_id),
			)
			.toEqual([materials, materials]);
		if (process.env.E2E_SCREENSHOT_DIR)
			await page.screenshot({
				path: join(
					process.env.E2E_SCREENSHOT_DIR,
					"inbox-mobile-selection.png",
				),
				fullPage: true,
			});
		await expect(page).toHaveURL(`${baseURL}/app`);
		await page.reload();
		await page.setViewportSize({ width: 1440, height: 1000 });
		await expect(boxes()).toHaveCount(9);
		await page.locator(`#inbox-row-${fixtureIds[0]}`).click();
		await expect(
			page.getByRole("combobox", { name: "Category", exact: true }),
		).toHaveValue(materials);
		await page
			.getByRole("button", { name: "Refresh details", exact: true })
			.click();
		await expect
			.poll(
				async () =>
					(
						await pool.query(
							"select status from enrichment_tasks where owner_id='demo-owner' and order_id=$1",
							[fixtureIds[0]],
						)
					).rows,
			)
			.toEqual([{ status: "pending" }]);
		await expect(
			page.getByText(
				"Details refresh queued. Keep the extension connected and sign in to the store.",
				{ exact: true },
			),
		).toBeVisible();
		await page
			.getByRole("button", { name: "Refresh details", exact: true })
			.click();
		await expect(
			page.getByText("Details refresh is already queued or in progress.", {
				exact: true,
			}),
		).toBeVisible();
		await page.goto(`/app/orders/${fixtureIds[0]}`);
		await expect(
			page.getByRole("button", { name: "Refresh details", exact: true }),
		).toBeVisible();
		const summary = page.getByRole("region", {
			name: "Recorded payment summary",
		});
		await expect(summary).toContainText("No payments recorded");
		async function recordAmount(amount: string, type: "deposit" | "balance") {
			await page
				.getByRole("button", { name: "Record payment", exact: true })
				.click();
			const dialog = page.getByRole("dialog", { name: "Record payment" });
			await dialog
				.getByRole("textbox", { name: "Payment amount" })
				.fill(amount);
			await dialog
				.getByRole("combobox", { name: "Payment type" })
				.selectOption(type);
			await dialog
				.getByRole("button", { name: "Record payment", exact: true })
				.click();
			await expect(dialog).toHaveCount(0);
		}
		await recordAmount("60.00", "deposit");
		await expect(summary).toContainText("Part paid");
		await expect(summary).toContainText("$60.00");
		await expect(summary).toContainText("$140.00");
		await page.reload();
		await expect(summary).toContainText("Part paid");
		await recordAmount("140.00", "balance");
		await expect(summary).toContainText("$200.00");
		await expect(summary).toContainText("$0.00");
		if (process.env.E2E_SCREENSHOT_DIR)
			await page.screenshot({
				path: join(process.env.E2E_SCREENSHOT_DIR, "order-payments.png"),
				fullPage: true,
			});
		await page.getByRole("button", { name: /^Void balance payment/ }).click();
		await page
			.getByRole("button", { name: "Confirm void", exact: true })
			.click();
		await expect(summary).toContainText("Part paid");
		await expect(page.getByText("Voided", { exact: true })).toBeVisible();
		const itemCategory = page.getByRole("combobox", {
			name: "Category for ESP32 module alpha",
		});
		await itemCategory.selectOption(equipment);
		await expect
			.poll(
				async () =>
					(
						await pool.query(
							"select category_id from order_items where order_id=$1",
							[fixtureIds[0]],
						)
					).rows[0]?.category_id,
			)
			.toBe(equipment);
		await expect(
			page.getByRole("combobox", { name: "Category", exact: true }),
		).toHaveValue(materials);

		await page.goto("/app/orders");
		await expect(boxes()).toHaveCount(27);
		await boxes().nth(1).click();
		await boxes()
			.nth(4)
			.click({ modifiers: ["Shift"] });
		await expect(checked()).toHaveCount(4);
		await expect(
			page.getByRole("combobox", { name: "Assign selected to category" }),
		).toBeVisible();
		await page.getByRole("button", { name: "Clear selection" }).click();
		await boxes().nth(4).click();
		await boxes()
			.nth(1)
			.click({ modifiers: ["Shift"] });
		await expect(checked()).toHaveCount(4);
		await boxes()
			.nth(3)
			.click({ modifiers: ["Shift"] });
		await expect(checked()).toHaveCount(2);
		await page
			.getByRole("combobox", { name: "Filter orders by category" })
			.selectOption("uncategorized");
		await expect(boxes()).toHaveCount(1);
		await expect(checked()).toHaveCount(0);
		await page.reload();
		await expect(
			page.getByRole("combobox", { name: "Filter orders by category" }),
		).toHaveValue("uncategorized");
		await expect(boxes()).toHaveCount(1);
		const downloadPromise = page.waitForEvent("download");
		if (process.env.E2E_SCREENSHOT_DIR)
			await page.screenshot({
				path: join(process.env.E2E_SCREENSHOT_DIR, "orders-uncategorized.png"),
				fullPage: true,
			});
		await page.getByRole("button", { name: "CSV", exact: true }).click();
		const file = await (await downloadPromise).path();
		if (!file) throw new Error("Missing filtered CSV");
		const csv = readFileSync(file, "utf8");
		expect(csv).toContain(`${stamp}2`);
		expect(csv).not.toContain(`${stamp}0`);
		expect(csv).not.toContain(`${stamp}3`);
		await boxes().first().check();
		await page
			.getByRole("combobox", { name: "Assign selected to category" })
			.selectOption(equipment);
		await confirmReview();
		await expect(boxes()).toHaveCount(0);
		await page
			.getByRole("combobox", { name: "Filter orders by category" })
			.selectOption(materials);
		await expect(boxes()).toHaveCount(10);
		// Native controls must not accept changes before hydration attaches handlers.
		await page.route("**/*", (route) =>
			route.request().resourceType() === "script"
				? route.abort()
				: route.fallback(),
		);
		await page.goto(`/app/orders?category=${materials}&page=2&size=50`);
		await expect(
			page.getByRole("combobox", { name: "Filter orders by category" }),
		).toBeDisabled();
		await page.unroute("**/*");
		await page.reload();
		await expect(
			page.getByRole("combobox", { name: "Color mode" }),
		).toBeEnabled();
		await expect(
			page.getByRole("combobox", { name: "Filter orders by category" }),
		).toHaveValue(materials);
		await page
			.getByRole("combobox", { name: "Filter orders by category" })
			.selectOption("uncategorized");
		await expect(page).not.toHaveURL(/page=2/);
		await expect(
			page.getByRole("combobox", { name: "Filter orders by category" }),
		).toHaveValue("uncategorized");
		await pool.query(
			"update orders set status='cancelled',status_text='Order closed' where owner_id='demo-owner' and id=$1",
			[fixtureIds[2]],
		);
		await page.goto("/app");
		await page
			.getByRole("combobox", { name: "Filter inbox by status" })
			.selectOption("cancelled");
		await expect(boxes()).toHaveCount(1);
		await page.getByRole("button", { name: "Select all shown" }).click();
		await page
			.getByRole("button", { name: "Ignore", exact: true })
			.first()
			.click();
		const review = page.getByRole("dialog", { name: "Review changes" });
		await expect(review).toContainText("1 scanned · 1 matched · 1 will change");
		await expect(review).toContainText("Review state · inbox → ignored");
		await confirmReview();
		await expect(boxes()).toHaveCount(0);
		await expect
			.poll(
				async () =>
					(
						await pool.query(
							"select review_state from orders where owner_id='demo-owner' and id=$1",
							[fixtureIds[2]],
						)
					).rows[0]?.review_state,
			)
			.toBe("ignored");
		expect(errors).toEqual([]);
	} finally {
		await pool.query(
			"delete from orders where owner_id=any($1) and id=any($2)",
			[["demo-owner", "demo-other"], fixtureIds],
		);
		await pool.query("delete from audit_event where subject_id=any($1)", [
			fixtureIds,
		]);
		await pool.end();
	}
});

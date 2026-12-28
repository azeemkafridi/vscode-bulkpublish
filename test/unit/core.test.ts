import { describe, expect, it } from "vitest";
import { buildPostBody, countsFor, limitFor, normalizeApiBase, parseChannel, planTargets, platformLabel, platformLength, zonedToUtcIso } from "../../src/lib/core";

const ch = (id: number, platform: string, extra: Record<string, unknown> = {}) => parseChannel({ id, platform, accountName: `acct${id}`, ...extra })!;

describe("channels", () => {
	it("uses accountName and flags unusable channels", () => {
		expect(ch(1, "x").name).toBe("acct1");
		expect(ch(2, "x", { isActive: false }).usable).toBe(false);
		expect(ch(3, "x", { needsReconnect: true }).problem).toMatch(/reconnect/);
		expect(ch(4, "x", { platformAvailable: false }).usable).toBe(false);
	});
	it("skips media-needing networks without the right media", () => {
		const list = [ch(1, "x"), ch(2, "instagram"), ch(3, "tiktok"), ch(4, "x", { isActive: false })];
		const none = planTargets(list, [1, 2, 3, 4, 99], null);
		expect(none.targets.map((t) => t.id)).toEqual([1]);
		expect(none.skipped.map((s) => s.reason)).toEqual(["needs an image or a video", "needs an image or a video", "is turned off in BulkPublish", "is no longer connected"]);
		expect(planTargets(list, [2, 3], "image").targets.map((t) => t.id)).toEqual([2, 3]);
		expect(buildPostBody([ch(3, "tiktok")], "Hi", 9, "image").postTypeOverrides).toEqual({ tiktok: "photo_slideshow" });
		expect(buildPostBody([ch(3, "tiktok")], "Hi", 9, "video").postTypeOverrides).toBeUndefined();
		expect(planTargets([ch(5, "youtube")], [5], "image").skipped[0].reason).toBe("needs a video");
		expect(planTargets(list, [2, 3], "video").targets.map((t) => t.id)).toEqual([2, 3]);
	});
});

describe("counts", () => {
	it("counts links as 23 on X and Mastodon only", () => {
		const t = "see https://example.com/a/very/long/path/that/goes/on/and/on";
		expect(platformLength(t, "x")).toBe(4 + 23);
		expect(platformLength(t, "mastodon")).toBe(4 + 23);
		expect(platformLength(t, "bluesky")).toBe([...t].length);
	});
	it("counts Telegram's visible text: Markdown marks and link addresses are not characters there", () => {
		const t = "**Sale** today: [read more](https://example.com/a/very/long/path)";
		expect(platformLength(t, "telegram")).toBe("Sale today: read more".length);
		// Plain text, and marks that are not formatting, count as typed.
		expect(platformLength("Name: ________ and 5*3*2", "telegram")).toBe(24);
		expect(platformLength("¯\\_(ツ)_/¯", "telegram")).toBe(9);
	});
	it("lets a Telegram post through when only its Markdown runs past 4096", () => {
		const link = "[a](https://example.com/" + "p".repeat(100) + ")";
		const t = "x".repeat(4000) + link.repeat(40);
		expect([...t].length).toBeGreaterThan(4096);
		expect(countsFor(t, ["telegram"])).toEqual([{ platform: "telegram", length: 4040, limit: 4096, over: false }]);
		expect(countsFor("x".repeat(4097), ["telegram"])[0].over).toBe(true);
	});
	it("flags a caption over any chosen network's limit", () => {
		const c = countsFor("a".repeat(290), ["x", "linkedin", "x"]);
		expect(c).toEqual([
			{ platform: "linkedin", length: 290, limit: 3000, over: false },
			{ platform: "x", length: 290, limit: 280, over: true },
		]);
	});
	it("gives X 25,000 only when every chosen X account has a paid subscription", () => {
		const premium = ch(1, "x", { metadata: { xSubscription: "Premium" } });
		const plus = ch(2, "x", { metadata: { xSubscription: "PremiumPlus" } });
		const basic = ch(3, "x", { metadata: { xSubscription: "Basic" } });
		const none = ch(4, "x", { metadata: { xSubscription: "None" } });
		const old = ch(5, "x", { metadata: {} });
		expect(premium.longPosts).toBe(true);
		expect(none.longPosts).toBeUndefined();
		expect(old.longPosts).toBeUndefined();
		expect(ch(6, "x").longPosts).toBeUndefined();
		expect(ch(7, "x", { metadata: { xSubscription: "PremiumLite" } }).longPosts).toBeUndefined();
		// X gives tier names only as examples, so spelling and case variants count.
		for (const tier of ["premium", "PREMIUM", "Premium+", "premium_plus", " basic "]) expect(ch(7, "x", { metadata: { xSubscription: tier } }).longPosts).toBe(true);
		// Only X reads the subscription.
		expect(ch(8, "linkedin", { metadata: { xSubscription: "Premium" } }).longPosts).toBeUndefined();

		const long = "a".repeat(1000);
		expect(countsFor(long, [premium])).toEqual([{ platform: "x", length: 1000, limit: 25000, over: false }]);
		expect(countsFor(long, [premium, plus, basic])[0].over).toBe(false);
		expect(countsFor("a".repeat(25001), [premium])[0]).toMatchObject({ limit: 25000, over: true });
		// One standard account among them keeps the whole post at 280.
		expect(countsFor(long, [premium, none])[0]).toMatchObject({ limit: 280, over: true });
		expect(countsFor(long, [old])[0]).toMatchObject({ limit: 280, over: true });
		expect(limitFor("x", ["x"])).toBe(280);
		expect(limitFor("linkedin", [premium])).toBe(3000);
		expect(limitFor("youtube", [premium])).toBe(5000);
		expect(limitFor("facebook", [premium])).toBe(63206);
		expect(limitFor("tumblr", [premium])).toBe(32768);
		expect(limitFor("shopify", [premium])).toBe(100000);
		expect(limitFor("webflow", [premium])).toBe(100000);
		expect(limitFor("dribbble", [premium])).toBe(5000);
		expect(limitFor("wordpress", [premium])).toBe(100000);
		expect(limitFor("wpcom", [premium])).toBe(100000);
		expect(limitFor("ghost", [premium])).toBe(100000);
		expect(limitFor("devto", [premium])).toBe(100000);
		expect(limitFor("blogger", [premium])).toBe(100000);
		expect(limitFor("lemmy", [premium])).toBe(10000);
		expect(limitFor("website", [premium])).toBe(100000);
		expect(limitFor("somewhere-else", [premium])).toBeNull();
	});
});

describe("Shopify Blog and Webflow CMS", () => {
	it("take text alone or an image, never a video", () => {
		const chosen = [ch(1, "shopify"), ch(2, "webflow"), ch(3, "x")];
		for (const media of [null, "image"] as const) expect(planTargets(chosen, [1, 2, 3], media).skipped).toEqual([]);
		const { targets, skipped } = planTargets(chosen, [1, 2, 3], "video");
		expect(targets.map((c) => c.platform)).toEqual(["x"]);
		expect(skipped.map((s) => `${platformLabel(s.platform)} ${s.reason}`)).toEqual(["Shopify Blog doesn't take video", "Webflow CMS doesn't take video"]);
	});
});

describe("Dribbble", () => {
	it("takes an image, never text alone or a video", () => {
		const chosen = [ch(1, "dribbble"), ch(2, "x")];
		expect(planTargets(chosen, [1, 2], "image").skipped).toEqual([]);
		for (const media of [null, "video"] as const) {
			const { targets, skipped } = planTargets(chosen, [1, 2], media);
			expect(targets.map((c) => c.platform)).toEqual(["x"]);
			expect(skipped.map((s) => `${platformLabel(s.platform)} ${s.reason}`)).toEqual(["Dribbble needs an image"]);
		}
	});
});

describe("WordPress, WordPress.com, Ghost, DEV, Blogger, Lemmy and Website", () => {
	it("take text alone or an image, and only WordPress takes a video", () => {
		const all = ["wordpress", "wpcom", "ghost", "devto", "blogger", "lemmy", "website"];
		const chosen = all.map((p, i) => ch(i + 1, p));
		const ids = chosen.map((c) => c.id);
		for (const media of [null, "image"] as const) expect(planTargets(chosen, ids, media).skipped).toEqual([]);
		const { targets, skipped } = planTargets(chosen, ids, "video");
		expect(targets.map((c) => c.platform)).toEqual(["wordpress"]);
		expect(skipped.map((s) => `${platformLabel(s.platform)} ${s.reason}`)).toEqual(
			["WordPress.com", "Ghost", "DEV", "Blogger", "Lemmy", "Website"].map((n) => `${n} doesn't take video`),
		);
		expect(platformLabel("wordpress")).toBe("WordPress");
	});
});

describe("post body", () => {
	it("asks Threads for an image post when an image is attached", () => {
		const b = buildPostBody([ch(1, "threads"), ch(2, "x")], "hi", 7, "image");
		expect(b).toEqual({ content: "hi", status: "draft", channels: [{ channelId: 1, platform: "threads" }, { channelId: 2, platform: "x" }], mediaFiles: [7], postTypeOverrides: { threads: "image" } });
	});
	it("asks Instagram for a reel and Pinterest for a video pin when a video is attached", () => {
		const b = buildPostBody([ch(1, "instagram"), ch(2, "pinterest"), ch(3, "snapchat"), ch(4, "threads")], "hi", 7, "video");
		expect(b.postTypeOverrides).toEqual({ instagram: "reel", pinterest: "video_pin", threads: "video" });
	});
	it("schedules with scheduledAt + timezone", () => {
		const b = buildPostBody([ch(1, "x")], "hi", null, null, { scheduledAt: "2030-01-01T09:00:00.000Z", timezone: "UTC" });
		expect(b.status).toBe("scheduled");
		expect(b).toMatchObject({ scheduledAt: "2030-01-01T09:00:00.000Z", timezone: "UTC" });
	});
});

describe("time and urls", () => {
	it("reads wall-clock time in a zone, across daylight saving", () => {
		expect(zonedToUtcIso("2030-01-15T09:30", "America/New_York")).toBe("2030-01-15T14:30:00.000Z");
		expect(zonedToUtcIso("2030-07-15T09:30", "America/New_York")).toBe("2030-07-15T13:30:00.000Z");
		expect(zonedToUtcIso("2030-07-15T09:30", "Asia/Karachi")).toBe("2030-07-15T04:30:00.000Z");
		expect(zonedToUtcIso("nope", "UTC")).toBeNull();
		expect(zonedToUtcIso("2030-07-15T09:30", "Not/AZone")).toBeNull();
	});
	it("allows http only for this machine", () => {
		expect(normalizeApiBase("http://localhost:4322/x")).toBe("http://localhost:4322");
		expect(normalizeApiBase("http://evil.example")).toBe("https://app.bulkpublish.com");
		expect(normalizeApiBase("https://app.bulkpublish.com/")).toBe("https://app.bulkpublish.com");
	});
});

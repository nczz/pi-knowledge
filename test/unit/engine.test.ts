import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CURRENT_EMBEDDING_INPUT_POLICY, CURRENT_URL_STRUCTURE_POLICY, KnowledgeEngine } from "../../src/engine.ts";
import { buildChunkEmbeddingText, preTokenizeForFTS } from "../../src/indexer/chunker.ts";
import type * as ModelWorkerClient from "../../src/model-worker-client.ts";
import { MutationBusyError } from "../../src/mutation-coordinator.ts";
import type * as SafeFetch from "../../src/network/safe-fetch.ts";
import {
	createKB,
	getChunksByKB,
	getIndexingJob,
	insertChunks,
	openDatabase,
	updateKBCounts,
	updateKBEmbeddingMetadata,
} from "../../src/storage/sqlite.ts";

const documentWorkerMock = vi.hoisted(() => ({
	extractDocument: vi.fn(),
}));
const safeFetchMock = vi.hoisted(() => ({
	fetchPublicText: vi.fn(),
}));

vi.mock("../../src/model-worker-client.ts", async (importOriginal) => ({
	...(await importOriginal<typeof ModelWorkerClient>()),
	extractDocumentInModelWorker: documentWorkerMock.extractDocument,
}));

vi.mock("../../src/network/safe-fetch.ts", async (importOriginal) => ({
	...(await importOriginal<typeof SafeFetch>()),
	fetchPublicText: safeFetchMock.fetchPublicText,
}));

const TEST_DIR = process.platform === "win32" ? join(homedir(), "pk-test-engine") : "/tmp/pk-test-engine";

describe("KnowledgeEngine", () => {
	let engine: KnowledgeEngine;

	beforeEach(async () => {
		rmSync(TEST_DIR, { recursive: true, force: true });
		engine = new KnowledgeEngine();
		await engine.initialize(TEST_DIR);
		safeFetchMock.fetchPublicText.mockReset();
		documentWorkerMock.extractDocument.mockReset();
	});

	afterEach(async () => {
		vi.unstubAllGlobals();
		vi.unstubAllEnvs();
		await engine.dispose();
		rmSync(TEST_DIR, { recursive: true, force: true });
	});

	describe("vector storage", () => {
		it("search reads persisted vectors consistently", async () => {
			// Add inline text KB
			await engine.add("This is a test document about authentication and OAuth tokens for testing.", "CacheTest");
			// Repeated searches should read persisted vectors consistently.
			const r1 = await engine.search("test", { mode: "fast" });
			const r2 = await engine.search("test", { mode: "fast" });
			expect(r1.total_count).toBe(r2.total_count);
		});

		it("persists embedding signature metadata for indexed KB vectors", async () => {
			await engine.add("Embedding metadata protects vector compatibility during search.", "EmbeddingMetadata");
			const [kb] = engine.list();

			expect(kb.embedding_model).toBe("multilingual-e5-small");
			expect(kb.embedding_dimension).toBe(384);
			expect(kb.embedding_signature).toContain("local:multilingual-e5-small");
			expect(kb.embedding_signature).toContain("dim=384");
		});

		it("skips vector retrieval for incompatible embedding signatures", async () => {
			await engine.add("OAuth token compatibility search should still have lexical evidence.", "IncompatibleVectors");
			const [kb] = engine.list();
			const db = openDatabase(TEST_DIR);
			try {
				updateKBEmbeddingMetadata(
					db,
					kb.id,
					"openai:text-embedding-3-small",
					"openai:text-embedding-3-small:dim=1536",
					1536,
				);
			} finally {
				db.close();
			}

			const doctorIssue = engine
				.doctor()
				.issues.find((issue) => issue.kb_name === "IncompatibleVectors" && issue.action_code === "rebuild_vectors");
			expect(doctorIssue?.severity).toBe("warning");

			const hybrid = await engine.search("OAuth token", { mode: "hybrid" });
			expect(hybrid.total_count).toBeGreaterThan(0);
			expect(hybrid.warnings?.join("\n")).toContain("vector retrieval was skipped");
			const semantic = await engine.search("OAuth token", { mode: "semantic" });
			expect(semantic.total_count).toBe(0);
			expect(semantic.warnings?.join("\n")).toContain("vector retrieval was skipped");
			expect(semantic.miss).toMatchObject({
				reason: "embedding_incompatible",
				action: "fix_embedding",
			});
		});

		it("reports decoration-only incompatibility across status, doctor, and search", async () => {
			await engine.add("繁體中文 OAuth 權杖與設定載入流程。", "繁中相容性");
			vi.stubEnv("PI_KNOWLEDGE_EMBEDDING_PREFIXES", "off");

			const snapshot = engine.statusSnapshot();
			const embedding = snapshot.embeddings[0];
			expect(embedding?.indexed_model).toBe("multilingual-e5-small");
			expect(embedding?.active_model).toBe("multilingual-e5-small");
			expect(embedding?.compatibility.cause).toBe("decoration");
			expect(embedding?.detail).toContain("indexed decoration q=query:d=passage differs");

			const doctorIssue = engine
				.doctor()
				.issues.find((issue) => issue.kb_name === "繁中相容性" && issue.action_code === "rebuild_vectors");
			expect(doctorIssue?.message).toContain("indexed decoration q=query:d=passage differs");

			const semantic = await engine.search("OAuth 權杖設定", { mode: "semantic" });
			expect(semantic.total_count).toBe(0);
			expect(semantic.warnings?.join("\n")).toContain("indexed decoration q=query:d=passage differs");
		});

		it("surfaces invalid active instructions without corrupting update state", async () => {
			const sourcePath = join(TEST_DIR, "設定診斷.txt");
			writeFileSync(sourcePath, "知識庫需要可理解的 embedding 設定。");
			await engine.add(sourcePath, "設定診斷");
			vi.stubEnv("PI_KNOWLEDGE_EMBEDDING_PREFIXES", "custom");
			vi.stubEnv("PI_KNOWLEDGE_EMBEDDING_QUERY_INSTRUCTION", "查詢：");

			const snapshot = engine.statusSnapshot();
			expect(snapshot.embeddings).toEqual([]);
			expect(snapshot.embedding_error).toContain("requires PI_KNOWLEDGE_EMBEDDING_DOCUMENT_INSTRUCTION");
			const doctorIssue = engine.doctor().issues.find((issue) => issue.action_code === "fix_embedding_config");
			expect(doctorIssue?.severity).toBe("blocking");
			expect(doctorIssue?.message).toContain("requires PI_KNOWLEDGE_EMBEDDING_DOCUMENT_INSTRUCTION");
			await expect(engine.update("設定診斷")).rejects.toThrow("requires PI_KNOWLEDGE_EMBEDDING_DOCUMENT_INSTRUCTION");
			expect(engine.list()[0]?.status).toBe("ready");
		});

		it("remove invalidates cache", async () => {
			await engine.add("Content about vector caching and memory management for knowledge bases.", "ToRemove");
			const [{ id }] = engine.list();
			expect(existsSync(join(TEST_DIR, "vectors", `${id}.bin`))).toBe(true);
			const before = await engine.search("vector", { mode: "fast" });
			expect(before.total_count).toBeGreaterThan(0);
			engine.remove("ToRemove");
			expect(existsSync(join(TEST_DIR, "vectors", `${id}.bin`))).toBe(false);
			const after = await engine.search("vector", { mode: "fast" });
			expect(after.total_count).toBe(0);
		});

		it("clear invalidates all caches", async () => {
			await engine.add("First knowledge base content about databases and SQL queries.", "KB1");
			await engine.add("Second knowledge base content about APIs and REST endpoints.", "KB2");
			const vectorPaths = engine.list().map((kb) => join(TEST_DIR, "vectors", `${kb.id}.bin`));
			expect(vectorPaths.every((path) => existsSync(path))).toBe(true);
			engine.clear();
			expect(engine.list().length).toBe(0);
			expect(vectorPaths.every((path) => !existsSync(path))).toBe(true);
		});
	});

	describe("schema migration", () => {
		it("opens existing DB without error", async () => {
			// Dispose and re-initialize (simulates restart)
			await engine.dispose();
			engine = new KnowledgeEngine();
			await engine.initialize(TEST_DIR);
			// Should not throw
			expect(engine.list()).toEqual([]);
		});

		it("migrates existing databases to include indexing job state", async () => {
			await engine.dispose();
			const db = openDatabase(TEST_DIR);
			db.prepare("UPDATE schema_version SET version = 1").run();
			db.prepare("DROP TABLE indexing_jobs").run();
			db.close();

			engine = new KnowledgeEngine();
			await engine.initialize(TEST_DIR);
			const migrated = openDatabase(TEST_DIR);
			const table = migrated
				.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'indexing_jobs'")
				.get();
			const version = migrated.prepare("SELECT version FROM schema_version").get() as { version: number };
			migrated.close();

			expect(table).toBeTruthy();
			expect(version.version).toBeGreaterThanOrEqual(2);
		});
	});

	describe("model mismatch warning", () => {
		it("no warning when model matches", async () => {
			await engine.add("Test content for model mismatch checking with enough text to be indexed.", "ModelTest");
			const result = await engine.search("model", { mode: "fast" });
			expect(result.warnings).toBeUndefined();
		});
	});

	describe("short file fallback", () => {
		it("indexes short content as single chunk", async () => {
			const { chunkCount } = await engine.add("Short but valid content.", "Short");
			expect(chunkCount).toBe(1);
		});
	});

	describe("add", () => {
		it("plans suggested exclusions without writing a knowledge base", () => {
			const projectDir = join(TEST_DIR, "plan-project");
			mkdirSync(join(projectDir, "node_modules"), { recursive: true });
			writeFileSync(join(projectDir, "src.ts"), "export const PlanSourceToken = true;");
			writeFileSync(join(projectDir, ".env"), "PLAN_SECRET_TOKEN=1");
			writeFileSync(join(projectDir, "node_modules", "pkg.js"), "export const PlanVendorToken = true;");
			writeFileSync(join(projectDir, "image.png"), Buffer.from([0x89, 0x50, 0x00]));

			const plan = engine.plan(projectDir);

			expect(engine.list()).toHaveLength(0);
			expect(plan.source_type).toBe("directory");
			expect(plan.scannable_files).toBe(1);
			expect(plan.skipped.by_reason.suggested_excluded).toBeGreaterThan(0);
			expect(plan.skipped.by_reason.binary).toBe(1);
		});

		it("rejects duplicate knowledge base names", async () => {
			await engine.add("Original content about authentication tokens and sessions.", "Duplicate");

			await expect(engine.add("Replacement content about billing invoices and payments.", "Duplicate")).rejects.toThrow(
				'Knowledge base "Duplicate" already exists',
			);
		});

		it("rejects missing local path-like sources instead of treating them as inline text", async () => {
			const missingPath = join(TEST_DIR, "missing-source.md");

			await expect(engine.add(missingPath, "Missing Source")).rejects.toThrow(/missing|does not exist/i);

			expect(engine.list()).toHaveLength(0);
		});

		it.skipIf(process.platform === "win32")(
			"rejects symlink file sources without creating a knowledge base",
			async () => {
				const target = join(TEST_DIR, "source-target.txt");
				const link = join(TEST_DIR, "source-link.txt");
				writeFileSync(target, "Symlink targets must not be indexed through a path alias.");
				symlinkSync(target, link);
				expect(() => engine.plan(link)).toThrow("non-symlink path");
				await expect(engine.planAsync(link)).rejects.toThrow("non-symlink file");

				await expect(engine.add(link, "Symlink Source")).rejects.toThrow("non-symlink file");
				expect(engine.list()).toHaveLength(0);
			},
		);

		it("plans and rejects oversized inline text before embedding", async () => {
			const source = "x".repeat(10 * 1024 * 1024 + 1);
			const plan = await engine.planAsync(source);

			expect(plan).toMatchObject({
				source_type: "text",
				scannable_files: 0,
				scannable_bytes: 0,
			});
			expect(plan.skipped.by_reason.oversized).toBe(1);
			await expect(engine.add(source, "Oversized Inline")).rejects.toThrow("Inline text exceeds");
			expect(engine.list()).toHaveLength(0);
		});

		it("persists and retrieves the tail of an oversized multilingual paragraph", async () => {
			const content = `開頭主題${"這是一段必須完整建立向量與全文索引的繁體中文內容".repeat(180)}TailBudgetToken`;

			const { kb, chunkCount } = await engine.add(content, "Embedding Budget");
			const db = openDatabase(TEST_DIR);
			const chunks = getChunksByKB(db, kb.id);
			db.close();
			const result = await engine.search("TailBudgetToken", { mode: "fast", kb_id: kb.id });

			expect(chunkCount).toBeGreaterThan(1);
			expect(chunks.some((chunk) => chunk.content.includes("TailBudgetToken"))).toBe(true);
			expect(result.total_count).toBe(1);
		});

		it("preserves URL heading boundaries for chunk metadata and retrieval", async () => {
			safeFetchMock.fetchPublicText.mockResolvedValueOnce(
				[
					"<html><body>",
					"<h1>Billing Guide</h1>",
					"<p>BillingHtmlToken explains invoices, payment retries, account balances, and reconciliation details.</p>",
					"<h2>Refund Policy</h2>",
					"<p>RefundHtmlTailToken explains approval rules, audit records, review ownership, and settlement timing.</p>",
					"</body></html>",
				].join(""),
			);

			const { kb, chunkCount } = await engine.add("https://example.test/guide", "Structured HTML");
			const db = openDatabase(TEST_DIR);
			const chunks = getChunksByKB(db, kb.id);
			db.close();
			const tail = await engine.search("RefundHtmlTailToken", { mode: "fast", kb_id: kb.id });

			expect(chunkCount).toBe(2);
			expect(chunks.map((chunk) => chunk.file_type)).toEqual(["html", "html"]);
			expect(chunks[0].metadata_json).toContain("Billing Guide");
			expect(chunks[1].metadata_json).toContain("Billing Guide > Refund Policy");
			expect(tail.total_count).toBe(1);
		});

		it("tracks the active mutation owner and releases it after overlapping add rejection", async () => {
			const first = engine.add("Original overlap content about authentication tokens and sessions.", "Overlap Add");
			const active = engine.statusSnapshot();
			const second = engine.add("Replacement overlap content about billing invoices and payments.", "Overlap Add");
			const secondAssertion = expect(second).rejects.toThrow(
				'Cannot start add for "Overlap Add"; add for "Overlap Add" is already running',
			);

			expect(active).toMatchObject({
				active_mutations: [{ operation: "add", target: "Overlap Add", started_at: expect.any(Number) }],
			});
			await secondAssertion;
			await first;
			expect(engine.statusSnapshot()).toMatchObject({ active_mutations: [] });
			expect(engine.list()).toHaveLength(1);
		});

		it("blocks clear while add is in flight", async () => {
			const addRun = engine.add("Clear guard content about authentication tokens and sessions.", "Clear Guard Add");

			expect(() => engine.clear()).toThrow(MutationBusyError);
			await addRun;
			expect(engine.list()).toHaveLength(1);
		});

		it("blocks remove while add is in flight", async () => {
			const addRun = engine.add("Remove guard content about authentication tokens and sessions.", "Remove Guard Add");

			expect(() => engine.remove("Remove Guard Add")).toThrow(MutationBusyError);
			await addRun;
			expect(engine.list()).toHaveLength(1);
		});

		it("does not idle-dispose the embedding model during large add batches", async () => {
			const projectDir = mkdtempSync(join(tmpdir(), "pk-large-add-"));
			try {
				for (let i = 0; i < 150; i++) {
					writeFileSync(
						join(projectDir, `doc-${i}.txt`),
						`Large batch document ${i} about AlphaBatchToken authentication and indexing reliability. `.repeat(3),
					);
				}

				const { chunkCount } = await engine.add(projectDir, "Large Batch");
				expect(chunkCount).toBe(150);
			} finally {
				rmSync(projectDir, { recursive: true, force: true });
			}
		});

		it("reports indexing progress with file counts and ETA", async () => {
			const projectDir = mkdtempSync(join(tmpdir(), "pk-progress-"));
			try {
				for (let i = 0; i < 70; i++) {
					writeFileSync(
						join(projectDir, `doc-${i}.txt`),
						`Progress document ${i} about ProgressToken stable indexing and observable batches. `.repeat(3),
					);
				}
				const updates: string[] = [];

				const { chunkCount } = await engine.add(projectDir, "Progress", (message) => updates.push(message));
				const db = openDatabase(TEST_DIR);
				const job = getIndexingJob(db, engine.list().find((kb) => kb.name === "Progress")?.id ?? "");
				db.close();

				expect(chunkCount).toBe(70);
				expect(job?.status).toBe("succeeded");
				expect(job?.phase).toBe("succeeded");
				expect(job?.processed_files).toBe(70);
				expect(job?.processed_chunks).toBe(70);
				expect(job?.message).toContain("Ready: 70 chunks");
				expect(updates.some((message) => message.includes("Planned directory scan: 70 files"))).toBe(true);
				expect(updates.some((message) => message.includes("Scanning"))).toBe(true);
				expect(updates.some((message) => message.includes("Scanned 70 files"))).toBe(true);
				expect(updates.some((message) => message.includes("skipped 0"))).toBe(true);
				expect(updates.some((message) => message.includes("chunks/s"))).toBe(true);
				expect(updates.some((message) => message.includes("Embedding batch"))).toBe(true);
				expect(updates.at(-1)).toContain("Ready: 70 chunks from 70 files");
			} finally {
				rmSync(projectDir, { recursive: true, force: true });
			}
		});

		it("uses the configured embedding batch size even when one file creates many chunks", async () => {
			const projectDir = mkdtempSync(join(tmpdir(), "pk-batch-cap-"));
			try {
				const paragraphs = Array.from({ length: 40 }, (_, i) =>
					`批次上限驗證 BatchCapToken${i}：每個段落都要維持有界 embedding batch，並保留日本語と Español 的多語內容。`.repeat(
						8,
					),
				);
				writeFileSync(join(projectDir, "large.md"), paragraphs.join("\n\n"));
				vi.stubEnv("PI_KNOWLEDGE_EMBEDDING_BATCH_SIZE", "17");
				const updates: string[] = [];

				await engine.add(projectDir, "Batch Cap", (message) => updates.push(message));

				const batchSizes = updates
					.map((message) => message.match(/Embedding batch of (\d+)/)?.[1])
					.filter((value): value is string => Boolean(value))
					.map(Number);
				expect(batchSizes.length).toBeGreaterThan(1);
				expect(Math.max(...batchSizes)).toBeLessThanOrEqual(17);
			} finally {
				rmSync(projectDir, { recursive: true, force: true });
			}
		});

		it("falls back to the default embedding batch size for fractional values below one", async () => {
			const projectDir = mkdtempSync(join(tmpdir(), "pk-batch-default-"));
			try {
				for (let i = 0; i < 70; i++) {
					writeFileSync(
						join(projectDir, `doc-${i}.txt`),
						`Default batch document ${i} about FractionalBatchToken indexing reliability. `.repeat(3),
					);
				}
				vi.stubEnv("PI_KNOWLEDGE_EMBEDDING_BATCH_SIZE", "0.5");
				const updates: string[] = [];

				await engine.add(projectDir, "Default Batch", (message) => updates.push(message));

				const batchSizes = updates
					.map((message) => message.match(/Embedding batch of (\d+)/)?.[1])
					.filter((value): value is string => Boolean(value))
					.map(Number);
				expect(batchSizes).toEqual([64, 6]);
			} finally {
				rmSync(projectDir, { recursive: true, force: true });
			}
		});

		it("directory indexing keeps ordinary config while skipping build output and obvious secrets", async () => {
			const projectDir = join(TEST_DIR, "project");
			mkdirSync(join(projectDir, "src"), { recursive: true });
			mkdirSync(join(projectDir, "bin"), { recursive: true });
			mkdirSync(join(projectDir, "obj"), { recursive: true });
			writeFileSync(join(projectDir, "src", "Program.cs"), 'public class Program { string topic = "AlphaSafeToken"; }');
			writeFileSync(join(projectDir, "settings.json"), '{"FeatureFlag":"ConfigShouldIndexToken"}');
			writeFileSync(join(projectDir, ".env"), "API_KEY=SecretShouldNotIndex");
			writeFileSync(join(projectDir, "service.key"), "PrivateKeyShouldNotIndex");
			writeFileSync(join(projectDir, "bin", "runtime.json"), '{"runtime":"BuildOutputShouldNotIndex"}');
			writeFileSync(join(projectDir, "obj", "assets.json"), '{"asset":"ObjShouldNotIndex"}');

			const { kb } = await engine.add(projectDir, "Filtered Project");

			expect(kb.file_count).toBe(2);
			const safe = await engine.search("AlphaSafeToken", { mode: "fast" });
			expect(safe.total_count).toBeGreaterThan(0);
			const config = await engine.search("ConfigShouldIndexToken", { mode: "fast" });
			expect(config.total_count).toBeGreaterThan(0);
			const secret = await engine.search("SecretShouldNotIndex", { mode: "fast" });
			expect(secret.total_count).toBe(0);
			const privateKey = await engine.search("PrivateKeyShouldNotIndex", { mode: "fast" });
			expect(privateKey.total_count).toBe(0);
			const build = await engine.search("BuildOutputShouldNotIndex", { mode: "fast" });
			expect(build.total_count).toBe(0);
		});

		it("can index suggested-excluded text after user-confirmed scope override", async () => {
			const projectDir = join(TEST_DIR, "confirmed-project");
			mkdirSync(join(projectDir, "src"), { recursive: true });
			mkdirSync(join(projectDir, "node_modules", "chosen"), { recursive: true });
			writeFileSync(join(projectDir, "src", "main.ts"), "export const MainToken = true;");
			writeFileSync(join(projectDir, ".env"), "CONFIRMED_SECRET_TOKEN=1");
			writeFileSync(
				join(projectDir, "node_modules", "chosen", "index.js"),
				"export const ConfirmedVendorToken = true;",
			);

			const { kb } = await engine.add(projectDir, "Confirmed Scope", undefined, undefined, {
				include_paths: [".env", "node_modules/chosen/index.js"],
			});

			expect(kb.file_count).toBe(3);
			expect(JSON.parse(engine.list().find((item) => item.id === kb.id)?.source_options ?? "{}")).toMatchObject({
				embedding_input_policy: CURRENT_EMBEDDING_INPUT_POLICY,
				include_paths: [".env", "node_modules/chosen/index.js"],
			});
			const secret = await engine.search("CONFIRMED_SECRET_TOKEN", { mode: "fast" });
			expect(secret.total_count).toBeGreaterThan(0);
			const vendor = await engine.search("ConfirmedVendorToken", { mode: "fast" });
			expect(vendor.total_count).toBeGreaterThan(0);

			writeFileSync(join(projectDir, ".env"), "CONFIRMED_SECRET_TOKEN=1\nUPDATED_CONFIRMED_SECRET=1");
			await engine.update("Confirmed Scope");
			const updated = await engine.search("UPDATED_CONFIRMED_SECRET", { mode: "fast" });
			expect(updated.total_count).toBeGreaterThan(0);
		});

		it("indexes AST-backed method symbols and structural chunk context", async () => {
			const projectDir = mkdtempSync(join(tmpdir(), "pk-ast-symbols-"));
			try {
				writeFileSync(
					join(projectDir, "auth.ts"),
					[
						"export class AuthenticationService {",
						"  authenticate(): boolean { return true; }",
						"  refreshToken(): string { return 'token'; }",
						"}",
					].join("\n"),
				);

				await engine.add(projectDir, "AST Symbols");
				const method = engine.symbolSearch("refreshToken", { exact: true, kb_id: "AST Symbols" });
				const db = openDatabase(TEST_DIR);
				const kbId = engine.list().find((kb) => kb.name === "AST Symbols")?.id ?? "";
				const [chunk] = getChunksByKB(db, kbId);
				db.close();

				expect(method.total_count).toBe(1);
				expect(method.results[0]).toMatchObject({
					kind: "function",
					container_name: "AuthenticationService",
					file_path: "auth.ts",
				});
				expect(buildChunkEmbeddingText(chunk)).toContain("Scope: AuthenticationService");
				expect(chunk.content).toContain("export class AuthenticationService");
				expect(chunk.content).not.toContain("Scope:");
			} finally {
				rmSync(projectDir, { recursive: true, force: true });
			}
		});
	});

	describe("update", () => {
		it("updates after search and diagnostics without leaving the database busy", async () => {
			const projectDir = mkdtempSync(join(tmpdir(), "pk-update-after-read-"));
			try {
				writeFileSync(
					join(projectDir, "a.txt"),
					"Initial ReadThenUpdateToken content about indexing reliability and vector search. ".repeat(3),
				);
				writeFileSync(
					join(projectDir, "b.txt"),
					"Supporting ReadThenUpdateToken material about diagnostics and status checks. ".repeat(3),
				);
				await engine.add(projectDir, "Read Then Update");

				const search = await engine.search("ReadThenUpdateToken reliability", { mode: "hybrid", limit: 1 });
				const diagnostics = engine.diagnose();
				const report = engine.doctor();
				writeFileSync(
					join(projectDir, "a.txt"),
					"Changed BusyRegressionToken content about indexing reliability and vector search. ".repeat(3),
				);

				const result = await engine.update("Read Then Update");
				const updated = await engine.search("BusyRegressionToken", { mode: "fast", limit: 1 });

				expect(search.total_count).toBeGreaterThan(0);
				expect(diagnostics).toHaveLength(1);
				expect(report.health_score).toBeGreaterThan(0);
				expect(result.added).toBe(1);
				expect(result.removed).toBe(1);
				expect(updated.total_count).toBeGreaterThan(0);
				expect(engine.list()[0].status).toBe("ready");
			} finally {
				rmSync(projectDir, { recursive: true, force: true });
			}
		});

		it("re-finalizes oversized chunks during source updates", async () => {
			const filePath = join(TEST_DIR, "long-update.txt");
			writeFileSync(filePath, `Initial${"更新前的繁體中文長段落內容".repeat(240)}InitialTailBudgetToken`);
			await engine.add(filePath, "Long Update");
			writeFileSync(filePath, `Changed${"更新後仍必須完整建立索引的繁體中文內容".repeat(240)}ChangedTailBudgetToken`);

			const update = await engine.update("Long Update");
			const result = await engine.search("ChangedTailBudgetToken", { mode: "fast", kb_id: "Long Update" });
			const stale = await engine.search("InitialTailBudgetToken", { mode: "fast", kb_id: "Long Update" });

			expect(update.added).toBeGreaterThan(1);
			expect(update.removed).toBeGreaterThan(1);
			expect(result.total_count).toBe(1);
			expect(stale.total_count).toBe(0);
		});

		it("rebuilds unchanged vectors when legacy embedding signature metadata is missing", async () => {
			const filePath = join(TEST_DIR, "legacy-signature.txt");
			writeFileSync(filePath, "LegacySignatureToken content about vector metadata compatibility.");
			await engine.add(filePath, "Legacy Signature");
			const [{ id }] = engine.list();
			const db = openDatabase(TEST_DIR);
			try {
				updateKBEmbeddingMetadata(db, id, "multilingual-e5-small", null, null);
			} finally {
				db.close();
			}

			const updates: string[] = [];
			const result = await engine.update("Legacy Signature", (message) => updates.push(message));
			const [kb] = engine.list();

			expect(result.added).toBe(1);
			expect(result.removed).toBe(1);
			expect(updates).toContain(
				'Embedding vectors for "Legacy Signature" are incompatible (the indexed embedding signature or dimension is missing); rebuilding all vectors',
			);
			expect(kb.embedding_signature).toContain("local:multilingual-e5-small");
			expect(kb.embedding_dimension).toBe(384);
		});

		it("repairs short vector files during update instead of marking the knowledge base error", async () => {
			const projectDir = mkdtempSync(join(tmpdir(), "pk-short-vector-update-"));
			try {
				writeFileSync(
					join(projectDir, "a.txt"),
					"ShortVectorAlphaToken content about vector repair and update recovery. ".repeat(3),
				);
				writeFileSync(
					join(projectDir, "b.txt"),
					"ShortVectorBetaToken content about vector repair and update recovery. ".repeat(3),
				);
				await engine.add(projectDir, "Short Vector Repair");
				const [{ id }] = engine.list();
				const vectorPath = join(TEST_DIR, "vectors", `${id}.bin`);
				const vectorFile = readFileSync(vectorPath);
				const header = Buffer.from(vectorFile.subarray(0, 8));
				const originalCount = header.readUInt32LE(0);
				const dimension = header.readUInt32LE(4);
				expect(originalCount).toBe(2);
				expect(dimension).toBe(384);
				header.writeUInt32LE(originalCount - 1, 0);
				writeFileSync(
					vectorPath,
					Buffer.concat([header, vectorFile.subarray(8, 8 + (originalCount - 1) * dimension * 4)]),
				);

				const result = await engine.update("Short Vector Repair");
				const [kb] = engine.list();
				const activeVectorPath = join(TEST_DIR, "vectors", kb.vector_file ?? `${id}.bin`);
				const repairedHeader = readFileSync(activeVectorPath).subarray(0, 8);

				expect(result).toEqual({ added: 2, removed: 2, unchanged: 0 });
				expect(kb.status).toBe("ready");
				expect(kb.chunk_count).toBe(2);
				expect(repairedHeader.readUInt32LE(0)).toBe(2);
				expect(repairedHeader.readUInt32LE(4)).toBe(384);
				expect(
					(await engine.search("ShortVectorBetaToken", { mode: "fast", kb_id: "Short Vector Repair" })).total_count,
				).toBe(1);
			} finally {
				rmSync(projectDir, { recursive: true, force: true });
			}
		});

		it("re-embeds a chunk when a stored vector read misses despite a matching header count", async () => {
			const projectDir = mkdtempSync(join(tmpdir(), "pk-missing-vector-update-"));
			try {
				writeFileSync(
					join(projectDir, "a.txt"),
					"MissingVectorAlphaToken content about vector repair and update recovery. ".repeat(3),
				);
				writeFileSync(
					join(projectDir, "b.txt"),
					"MissingVectorBetaToken content about vector repair and update recovery. ".repeat(3),
				);
				await engine.add(projectDir, "Missing Vector Repair");
				const [{ id }] = engine.list();
				const vectorPath = join(TEST_DIR, "vectors", `${id}.bin`);
				const vectorFile = readFileSync(vectorPath);
				const header = vectorFile.subarray(0, 8);
				const originalCount = header.readUInt32LE(0);
				const dimension = header.readUInt32LE(4);
				expect(originalCount).toBe(2);
				expect(dimension).toBe(384);
				writeFileSync(vectorPath, Buffer.concat([header, vectorFile.subarray(8, 8 + dimension * 4)]));
				const updates: string[] = [];

				const result = await engine.update("Missing Vector Repair", (message) => updates.push(message));
				const [kb] = engine.list();
				const activeVectorPath = join(TEST_DIR, "vectors", kb.vector_file ?? `${id}.bin`);
				const repairedHeader = readFileSync(activeVectorPath).subarray(0, 8);

				expect(result).toEqual({ added: 0, removed: 0, unchanged: 2 });
				expect(kb.status).toBe("ready");
				expect(repairedHeader.readUInt32LE(0)).toBe(2);
				expect(updates.some((message) => message.includes("Re-embedding chunk with missing stored vector"))).toBe(true);
				expect(
					(await engine.search("MissingVectorBetaToken", { mode: "fast", kb_id: "Missing Vector Repair" })).total_count,
				).toBe(1);
			} finally {
				rmSync(projectDir, { recursive: true, force: true });
			}
		});

		it("coalesces overlapping updates for the same knowledge base", async () => {
			const filePath = join(TEST_DIR, "coalesce.txt");
			mkdirSync(TEST_DIR, { recursive: true });
			writeFileSync(filePath, "Original coalesced update content about stable indexing.");
			await engine.add(filePath, "Coalesced Update");
			writeFileSync(filePath, "Changed CoalescedUpdateToken content about stable indexing.");
			const secondUpdates: string[] = [];

			const first = engine.update("Coalesced Update");
			const second = engine.update("Coalesced Update", (message) => secondUpdates.push(message));
			const [firstResult, secondResult] = await Promise.all([first, second]);

			expect(secondUpdates).toContain('Update already running for "Coalesced Update"; waiting for the active update.');
			expect(secondResult).toEqual(firstResult);
			expect(firstResult.added).toBe(1);
			expect(firstResult.removed).toBe(1);
			expect(engine.list()[0].status).toBe("ready");
		});

		it("blocks remove and clear while update is in flight", async () => {
			const sourcePath = join(TEST_DIR, "update-guard.txt");
			writeFileSync(sourcePath, "Initial update guard content about authentication tokens.");
			await engine.add(sourcePath, "Update Guard");
			const [{ id }] = engine.list();
			const updateRun = engine.update(id);

			expect(() => engine.remove(id)).toThrow(MutationBusyError);
			expect(() => engine.clear()).toThrow(MutationBusyError);
			await updateRun;
		});

		it("updates URL knowledge bases by re-fetching the source", async () => {
			let body = "<html><body>Original URL content about authentication tokens and sessions.</body></html>";
			safeFetchMock.fetchPublicText.mockImplementation(async () => body);

			const added = await engine.add("https://example.test/docs", "URL");
			const db = openDatabase(TEST_DIR);
			try {
				db.prepare("UPDATE knowledge_bases SET source_options = ? WHERE id = ?").run(
					JSON.stringify({ embedding_input_policy: CURRENT_EMBEDDING_INPUT_POLICY }),
					added.kb.id,
				);
			} finally {
				db.close();
			}
			expect(
				engine
					.doctor()
					.issues.some((issue) => issue.kb_name === "URL" && issue.message.includes("structure-preserving HTML")),
			).toBe(true);
			body = "<html><body>Changed URL content about billing invoices and payments.</body></html>";

			const result = await engine.update("URL");
			const sourceOptions = JSON.parse(engine.list()[0].source_options ?? "{}") as {
				url_structure_policy?: number;
			};
			expect(result.added).toBeGreaterThan(0);
			expect(engine.list()[0].source_type).toBe("url");
			expect(sourceOptions.url_structure_policy).toBe(CURRENT_URL_STRUCTURE_POLICY);
			expect(
				engine
					.doctor()
					.issues.some((issue) => issue.kb_name === "URL" && issue.message.includes("structure-preserving HTML")),
			).toBe(false);
		});

		it("honors cancellation before embedding changed chunks", async () => {
			const filePath = join(TEST_DIR, "source.ts");
			mkdirSync(TEST_DIR, { recursive: true });
			writeFileSync(
				filePath,
				"export function preservedSymbol() {}\nInitial content about authentication tokens and sessions.",
			);
			await engine.add(filePath, "Cancellable");
			writeFileSync(filePath, "Changed content about billing invoices and payments.");

			const controller = new AbortController();
			controller.abort();

			await expect(engine.update("Cancellable", undefined, controller.signal)).rejects.toThrow("Cancelled");
			const db = openDatabase(TEST_DIR);
			const kbId = engine.list().find((kb) => kb.name === "Cancellable")?.id ?? "";
			const job = getIndexingJob(db, kbId);
			const [chunk] = getChunksByKB(db, kbId);
			db.close();
			expect(job?.status).toBe("succeeded");
			expect(job?.message).not.toBe("Update cancelled.");
			expect(engine.list().find((kb) => kb.name === "Cancellable")?.status).toBe("ready");
			expect(engine.list().find((kb) => kb.name === "Cancellable")?.chunk_count).toBe(1);
			expect((await engine.search("billing", { mode: "fast", kb_id: "Cancellable" })).total_count).toBe(0);
			expect(chunk?.content).toContain("export function preservedSymbol() {}");
			expect(engine.symbolSearch("preservedSymbol", { exact: true, kb_id: "Cancellable" }).total_count).toBe(1);
		});

		it("keeps the published generation searchable when an update fails after staging new chunks", async () => {
			const filePath = join(TEST_DIR, "recoverable-update.txt");
			writeFileSync(filePath, "PublishedGenerationToken content remains searchable after an update failure.");
			await engine.add(filePath, "Recoverable Update");
			const before = engine.list()[0];
			const originalVectorPath = join(TEST_DIR, "vectors", before.vector_file ?? `${before.id}.bin`);
			const originalVector = readFileSync(originalVectorPath);
			writeFileSync(filePath, "UnpublishedGenerationToken content must not leak from failed staging.");

			await expect(
				engine.update("Recoverable Update", (message) => {
					if (message.startsWith("Stored update batch:")) throw new Error("forced progress failure");
				}),
			).rejects.toThrow("forced progress failure");

			const after = engine.list()[0];
			const db = openDatabase(TEST_DIR);
			const job = getIndexingJob(db, after.id);
			const stagedChunks = db
				.prepare("SELECT COUNT(*) AS count FROM update_staged_chunks WHERE kb_id = ?")
				.get(after.id) as { count: number };
			db.close();
			expect(after.status).toBe("ready");
			expect(after.updated_at).toBe(before.updated_at);
			expect(after.indexed_at).toBe(before.indexed_at);
			expect(after.chunk_count).toBe(before.chunk_count);
			expect(after.vector_file).toBe(before.vector_file);
			expect(readFileSync(originalVectorPath)).toEqual(originalVector);
			expect(stagedChunks.count).toBe(0);
			expect(job?.status).toBe("failed");
			expect(
				engine
					.doctor()
					.issues.some(
						(issue) =>
							issue.kb_name === "Recoverable Update" &&
							issue.message.includes("previous published generation remains searchable"),
					),
			).toBe(true);
			expect((await engine.search("PublishedGenerationToken", { mode: "fast", kb_id: after.id })).total_count).toBe(1);
			expect((await engine.search("UnpublishedGenerationToken", { mode: "fast", kb_id: after.id })).total_count).toBe(
				0,
			);
		});

		it("persists retryable provider failures while preserving the published update generation", async () => {
			const filePath = join(TEST_DIR, "provider-failure-update.txt");
			writeFileSync(filePath, "PublishedProviderToken remains searchable after a provider failure.");
			await engine.add(filePath, "Provider Failure Update");
			const before = engine.list()[0];
			writeFileSync(filePath, "UnpublishedProviderToken must not leak from failed provider staging.");
			vi.stubEnv("PI_KNOWLEDGE_EMBEDDING", "openai:test-embedding");
			vi.stubEnv("PI_KNOWLEDGE_EMBEDDING_BASE_URL", "https://embedding.example/v1");
			vi.stubGlobal(
				"fetch",
				vi.fn().mockResolvedValue(new Response("provider overloaded", { status: 503, statusText: "Unavailable" })),
			);

			await expect(engine.update("Provider Failure Update")).rejects.toThrow(
				"OpenAI embedding API error: 503 provider overloaded",
			);

			const after = engine.list()[0];
			const db = openDatabase(TEST_DIR);
			const job = getIndexingJob(db, after.id);
			db.close();
			expect(after.status).toBe("ready");
			expect(after.updated_at).toBe(before.updated_at);
			expect(after.indexed_at).toBe(before.indexed_at);
			expect(job).toMatchObject({
				status: "failed",
				error_provider: "embedding",
				provider_operation: "embed_documents",
				error_kind: "http",
				error_status: 503,
				error_code: null,
			});
			expect(
				engine
					.doctor()
					.issues.find(
						(issue) => issue.kb_name === "Provider Failure Update" && issue.action_code === "retry_provider_request",
					),
			).toMatchObject({ severity: "warning" });
			expect((await engine.search("PublishedProviderToken", { mode: "fast", kb_id: after.id })).total_count).toBe(1);
			expect((await engine.search("UnpublishedProviderToken", { mode: "fast", kb_id: after.id })).total_count).toBe(0);
		});

		it("releases the global mutation after a network provider failure so unrelated writes can continue", async () => {
			const failedSource = join(TEST_DIR, "network-failure-update.txt");
			const unrelatedSource = join(TEST_DIR, "unrelated-update.txt");
			writeFileSync(failedSource, "PublishedNetworkToken remains available after a network failure.");
			writeFileSync(unrelatedSource, "UnrelatedInitialToken remains independently updateable.");
			await engine.add(failedSource, "Network Failure Update");
			await engine.add(unrelatedSource, "Unrelated Update");
			writeFileSync(failedSource, "UnpublishedNetworkToken must not become visible.");
			vi.stubEnv("PI_KNOWLEDGE_EMBEDDING", "openai:test-embedding");
			vi.stubEnv("PI_KNOWLEDGE_EMBEDDING_BASE_URL", "https://embedding.example/v1");
			const cause = Object.assign(new Error("connection refused"), { code: "ECONNREFUSED" });
			vi.stubGlobal(
				"fetch",
				vi.fn(async () => {
					throw new TypeError("fetch failed", { cause });
				}),
			);

			await expect(engine.update("Network Failure Update")).rejects.toThrow("fetch failed");
			expect(engine.statusSnapshot().active_mutations).toEqual([]);

			vi.unstubAllGlobals();
			vi.unstubAllEnvs();
			writeFileSync(unrelatedSource, "UnrelatedChangedToken proves cross-KB writes recover without daemon restart.");
			await expect(engine.update("Unrelated Update")).resolves.toMatchObject({ added: 1, removed: 1 });
			expect(engine.remove("Network Failure Update")).toBe(true);
			expect(
				(await engine.search("UnrelatedChangedToken", { mode: "fast", kb_id: "Unrelated Update" })).total_count,
			).toBe(1);
		});

		it("updates document files from extractors instead of raw UTF-8 bytes", async () => {
			const filePath = join(TEST_DIR, "source.docx");
			writeFileSync(filePath, Buffer.from([0x50, 0x4b, 0x03, 0x04, 0xff, 0x00]));
			documentWorkerMock.extractDocument
				.mockResolvedValueOnce({
					content: "初始 DOCX 抽取內容：InitialDocxToken 身分驗證與工作階段。",
					fileType: "docx",
				})
				.mockResolvedValueOnce({
					content: "更新 DOCX 抽取內容：ChangedDocxToken 帳務與發票。",
					fileType: "docx",
				});

			await engine.add(filePath, "Docx Update");
			writeFileSync(filePath, Buffer.from([0x50, 0x4b, 0x03, 0x04, 0xfe, 0x00]));

			const result = await engine.update("Docx Update");

			expect(result.added).toBe(1);
			expect(result.removed).toBe(1);
			expect((await engine.search("ChangedDocxToken", { mode: "fast", kb_id: "Docx Update" })).total_count).toBe(1);
			expect((await engine.search("InitialDocxToken", { mode: "fast", kb_id: "Docx Update" })).total_count).toBe(0);
		});

		it("extracts DOCX files found during directory add and update", async () => {
			const projectDir = mkdtempSync(join(tmpdir(), "pk-directory-docx-"));
			try {
				const docxPath = join(projectDir, "handbook.docx");
				writeFileSync(docxPath, Buffer.from([0x50, 0x4b, 0x03, 0x04, 0xff, 0x00]));
				documentWorkerMock.extractDocument
					.mockResolvedValueOnce({
						content: "目錄初始 DOCX：DirectoryDocxInitialToken 身分驗證與工作階段。",
						fileType: "docx",
					})
					.mockResolvedValueOnce({
						content: "目錄更新 DOCX：DirectoryDocxChangedToken 帳務與發票。",
						fileType: "docx",
					});

				const added = await engine.add(projectDir, "Directory Docx");
				expect(added.kb.file_count).toBe(1);
				expect(
					(await engine.search("DirectoryDocxInitialToken", { mode: "fast", kb_id: "Directory Docx" })).total_count,
				).toBe(1);

				writeFileSync(docxPath, Buffer.from([0x50, 0x4b, 0x03, 0x04, 0xfe, 0x00]));
				const updated = await engine.update("Directory Docx");

				expect(updated.added).toBe(1);
				expect(updated.removed).toBe(1);
				expect(
					(await engine.search("DirectoryDocxChangedToken", { mode: "fast", kb_id: "Directory Docx" })).total_count,
				).toBe(1);
				expect(
					(await engine.search("DirectoryDocxInitialToken", { mode: "fast", kb_id: "Directory Docx" })).total_count,
				).toBe(0);
			} finally {
				rmSync(projectDir, { recursive: true, force: true });
			}
		});

		it("skips failed document extraction during directory add without failing the KB", async () => {
			const projectDir = mkdtempSync(join(tmpdir(), "pk-directory-docx-add-skip-"));
			try {
				const docxPath = join(projectDir, "broken.docx");
				writeFileSync(join(projectDir, "valid.ts"), "export const ValidAddToken = 'indexed';");
				writeFileSync(docxPath, Buffer.from([0x50, 0x4b, 0x03, 0x04, 0xff, 0x00]));
				documentWorkerMock.extractDocument.mockRejectedValueOnce(new Error("corrupt document"));

				const added = await engine.add(projectDir, "Directory Docx Add Skip");

				const db = openDatabase(TEST_DIR);
				const job = getIndexingJob(db, added.kb.id);
				db.close();
				expect(added.kb.status).toBe("ready");
				expect(added.kb.file_count).toBe(1);
				expect(job?.status).toBe("succeeded");
				expect(job?.skipped_total).toBe(1);
				expect(job?.message).toContain("extraction_failed: 1");
				expect(
					(await engine.search("ValidAddToken", { mode: "fast", kb_id: "Directory Docx Add Skip" })).total_count,
				).toBe(1);
			} finally {
				rmSync(projectDir, { recursive: true, force: true });
			}
		});

		it("skips a failed directory extraction while preserving prior chunks for that file", async () => {
			const projectDir = mkdtempSync(join(tmpdir(), "pk-directory-docx-update-failure-"));
			try {
				const docxPath = join(projectDir, "handbook.docx");
				const validPath = join(projectDir, "valid.ts");
				writeFileSync(validPath, "export const InitialValidUpdateToken = 'indexed';");
				writeFileSync(docxPath, Buffer.from([0x50, 0x4b, 0x03, 0x04, 0xff, 0x00]));
				documentWorkerMock.extractDocument.mockResolvedValueOnce({
					content: "更新前 DOCX：InitialPreservedDocToken。",
					fileType: "docx",
				});

				const added = await engine.add(projectDir, "Directory Docx Update Failure");
				writeFileSync(validPath, "export const ChangedValidUpdateToken = 'indexed';");
				writeFileSync(docxPath, Buffer.from([0x50, 0x4b, 0x03, 0x04, 0xfe, 0x00]));
				documentWorkerMock.extractDocument.mockRejectedValueOnce(new Error("corrupt updated document"));

				const updated = await engine.update("Directory Docx Update Failure");

				const db = openDatabase(TEST_DIR);
				const job = getIndexingJob(db, added.kb.id);
				const chunks = getChunksByKB(db, added.kb.id);
				db.close();
				expect(updated).toMatchObject({ added: 1, removed: 1 });
				expect(engine.list().find((kb) => kb.id === added.kb.id)?.status).toBe("ready");
				expect(job?.status).toBe("succeeded");
				expect(job?.skipped_total).toBe(1);
				expect(chunks.some((chunk) => chunk.content.includes("InitialValidUpdateToken"))).toBe(false);
				expect(chunks.some((chunk) => chunk.content.includes("InitialPreservedDocToken"))).toBe(true);
				expect(chunks.some((chunk) => chunk.content.includes("ChangedValidUpdateToken"))).toBe(true);
				expect(engine.diagnose()[0]?.stale_files).toContain("handbook.docx");
				expect((await engine.diagnoseAsync())[0]?.stale_files).toContain("handbook.docx");
			} finally {
				rmSync(projectDir, { recursive: true, force: true });
			}
		});

		it("reports batched progress while embedding many changed chunks", async () => {
			const projectDir = mkdtempSync(join(tmpdir(), "pk-large-update-"));
			try {
				for (let i = 0; i < 70; i++) {
					writeFileSync(
						join(projectDir, `doc-${i}.txt`),
						`Initial update document ${i} about BatchUpdateToken stable indexing and observable changes. `.repeat(3),
					);
				}
				await engine.add(projectDir, "Large Update");
				for (let i = 0; i < 70; i++) {
					writeFileSync(
						join(projectDir, `doc-${i}.txt`),
						`Changed update document ${i} about BatchUpdateToken stable indexing and observable changes. `.repeat(3),
					);
				}
				const updates: string[] = [];

				const result = await engine.update("Large Update", (message) => updates.push(message));

				expect(result.added).toBe(70);
				expect(result.removed).toBe(70);
				expect(updates.some((message) => message.includes("Embedding update batch"))).toBe(true);
				expect(updates.some((message) => message.includes("Stored update batch"))).toBe(true);
				expect(updates.some((message) => message.includes("Changes: +70 -70 =0"))).toBe(true);
				expect(updates.at(-1)).toBe("Ready: +70 -70 =0");
			} finally {
				rmSync(projectDir, { recursive: true, force: true });
			}
		});

		it("removes one duplicate-content file without orphaning stale chunks", async () => {
			const projectDir = mkdtempSync(join(tmpdir(), "pk-duplicate-update-"));
			try {
				const duplicateContent = "DuplicateIdentityToken shared content that appears in multiple source files.";
				writeFileSync(join(projectDir, "a.txt"), duplicateContent);
				writeFileSync(join(projectDir, "b.txt"), duplicateContent);
				await engine.add(projectDir, "Duplicate Identity");

				unlinkSync(join(projectDir, "b.txt"));
				const result = await engine.update("Duplicate Identity");
				const diagnostics = engine.diagnose().find((item) => item.kb_name === "Duplicate Identity");

				expect(result.added).toBe(0);
				expect(result.removed).toBe(1);
				expect(result.unchanged).toBe(1);
				expect(diagnostics?.orphan_files).toEqual([]);
				expect(diagnostics?.indexed_files).toBe(1);
			} finally {
				rmSync(projectDir, { recursive: true, force: true });
			}
		});
	});

	describe("search", () => {
		it("classifies an empty knowledge store without running diagnostics", async () => {
			const result = await engine.search("missing", { mode: "fast" });

			expect(result.miss).toMatchObject({
				reason: "no_knowledge_bases",
				action: "add_knowledge_base",
				searched_kbs: [],
				skipped_kbs: [],
			});
		});

		it("does not recommend another search mode when selected knowledge bases have no chunks", async () => {
			const db = openDatabase(TEST_DIR);
			try {
				createKB(db, { name: "Empty", source_type: "text" });
				const indexing = createKB(db, { name: "Indexing", source_type: "text" });
				db.prepare("UPDATE knowledge_bases SET status = 'indexing' WHERE id = ?").run(indexing.id);
			} finally {
				db.close();
			}

			const scoped = await engine.search("missing", { mode: "auto", kb_id: "Empty" });
			const all = await engine.search("missing", { mode: "fast" });

			expect(scoped.miss).toMatchObject({
				reason: "no_indexed_chunks",
				action: "fix_knowledge_base",
				searched_kbs: [{ name: "Empty", chunk_count: 0 }],
				skipped_kbs: [],
			});
			expect(scoped.miss?.attempts).toHaveLength(1);
			expect(all.miss).toMatchObject({
				reason: "no_indexed_chunks",
				action: "wait_for_indexing",
				skipped_kbs: [{ name: "Indexing", status: "indexing" }],
			});
		});

		it("distinguishes an unknown knowledge base filter from a query miss", async () => {
			await engine.add("Known knowledge base content.", "Known");

			const result = await engine.search("missing", { mode: "fast", kb_id: "Unknown" });

			expect(result.miss).toMatchObject({
				reason: "knowledge_base_not_found",
				action: "fix_kb_id",
				requested_kb_id: "Unknown",
			});
		});

		it("accepts a knowledge base name in kb_id", async () => {
			const { kb } = await engine.add(
				"Scoped search content about SearchByNameToken and exact knowledge base names.",
				"Search Scope",
			);

			const byName = await engine.search("SearchByNameToken", { mode: "fast", kb_id: "Search Scope" });
			expect(byName.total_count).toBeGreaterThan(0);

			const byId = await engine.search("SearchByNameToken", { mode: "fast", kb_id: kb.id });
			expect(byId.total_count).toBe(byName.total_count);
		});

		it("enforces one global candidate budget across knowledge bases with stable pagination", async () => {
			const db = openDatabase(TEST_DIR);
			try {
				for (let kbIndex = 0; kbIndex < 2; kbIndex++) {
					const kb = createKB(db, {
						name: `Bounded Search ${kbIndex}`,
						source_type: "text",
					});
					const chunks = Array.from({ length: 200 }, (_, chunkIndex) => {
						const content = `GlobalBoundToken architecture candidate ${kbIndex}-${chunkIndex}`;
						return {
							content_hash: `bound-${kbIndex}-${chunkIndex}`,
							content,
							content_tokenized: preTokenizeForFTS(content),
							file_path: `kb-${kbIndex}/candidate-${chunkIndex}.md`,
							file_type: "markdown",
							start_line: 1,
							end_line: 1,
							metadata_json: "{}",
						};
					});
					insertChunks(db, kb.id, chunks);
					updateKBCounts(db, kb.id, chunks.length, chunks.length);
				}
			} finally {
				db.close();
			}

			const firstPage = await engine.search("GlobalBoundToken", {
				mode: "fast",
				profile: "precision",
				limit: 50,
				diversity: "off",
			});
			const secondPage = await engine.search("GlobalBoundToken", {
				mode: "fast",
				profile: "precision",
				limit: 50,
				offset: 50,
				diversity: "off",
			});
			const repeatedFirstPage = await engine.search("GlobalBoundToken", {
				mode: "fast",
				profile: "precision",
				limit: 50,
				diversity: "off",
			});
			const emptyPage = await engine.search("GlobalBoundToken", {
				mode: "fast",
				profile: "precision",
				limit: 50,
				offset: 400,
				diversity: "off",
			});

			expect(firstPage.results).toHaveLength(50);
			expect(firstPage.total_count).toBe(300);
			expect(firstPage.has_more).toBe(true);
			expect(firstPage.tuning).toMatchObject({
				candidate_limit: 300,
				retrieval_limit_per_kb: 300,
				retrieved_candidates: 400,
				threshold_candidates: 400,
				eligible_candidates: 400,
				filtered_candidates: 400,
				diversity_candidates: 300,
				candidate_pool_truncated: true,
			});
			expect(secondPage.results).toHaveLength(50);
			const firstPagePaths = new Set(firstPage.results.map((result) => result.file_path));
			expect(secondPage.results.every((result) => !firstPagePaths.has(result.file_path))).toBe(true);
			expect(repeatedFirstPage.results.map((result) => result.file_path)).toEqual(
				firstPage.results.map((result) => result.file_path),
			);
			expect(emptyPage.results).toEqual([]);
			expect(emptyPage.total_count).toBe(400);
			expect(emptyPage.miss).toMatchObject({
				reason: "page_out_of_range",
				action: "reset_offset",
				total_results: 400,
			});
		});

		it("diversifies repeated hits from the same file", async () => {
			const projectDir = mkdtempSync(join(tmpdir(), "pk-diversity-"));
			try {
				writeFileSync(
					join(projectDir, "dominant.md"),
					[
						"# Dominant One",
						"AlphaDiversityToken repeated material about billing workflows and permission policy.",
						"# Dominant Two",
						"AlphaDiversityToken repeated material about billing workflows and permission policy.",
						"# Dominant Three",
						"AlphaDiversityToken repeated material about billing workflows and permission policy.",
					].join("\n\n"),
				);
				writeFileSync(
					join(projectDir, "secondary.md"),
					"# Secondary\n\nAlphaDiversityToken independent material about audit workflows and command visibility.",
				);

				await engine.add(projectDir, "Diversity");
				const result = await engine.search("AlphaDiversityToken workflows", {
					mode: "fast",
					limit: 3,
					diversity: "strong",
				});

				expect(result.results.map((r) => r.file_path)).toContain("secondary.md");
			} finally {
				rmSync(projectDir, { recursive: true, force: true });
			}
		});

		it("adaptive mode expands a relevant seed with neighboring context", async () => {
			const projectDir = mkdtempSync(join(tmpdir(), "pk-adaptive-"));
			try {
				writeFileSync(
					join(projectDir, "guide.md"),
					[
						"# Search Setup",
						"AdaptiveSeedToken explains the searchable setup flow and retrieval trigger.",
						"# Operational Context",
						"NeighborContextToken explains the operational caveat that should travel with nearby search setup.",
					].join("\n\n"),
				);

				await engine.add(projectDir, "Adaptive");
				const result = await engine.search("AdaptiveSeedToken", { mode: "adaptive", limit: 1 });

				expect(result.results[0].content).toContain("AdaptiveSeedToken");
				expect(result.results[0].content).toContain("NeighborContextToken");
				expect(result.results[0].snippet).toContain("AdaptiveSeedToken");
			} finally {
				rmSync(projectDir, { recursive: true, force: true });
			}
		});

		it("adaptive mode collapses overlapping seed windows", async () => {
			const projectDir = mkdtempSync(join(tmpdir(), "pk-adaptive-overlap-"));
			try {
				writeFileSync(
					join(projectDir, "cluster.md"),
					[
						"# Cluster One",
						"OverlapSeedToken explains permissions and visibility in the first nearby section.",
						"# Cluster Two",
						"OverlapSeedToken explains permissions and visibility in the second nearby section.",
						"# Cluster Three",
						"OverlapSeedToken explains permissions and visibility in the third nearby section.",
						"# Cluster Four",
						"OverlapSeedToken explains permissions and visibility in the fourth nearby section.",
					].join("\n\n"),
				);

				await engine.add(projectDir, "Adaptive Overlap");
				const result = await engine.search("OverlapSeedToken permissions visibility", {
					mode: "adaptive",
					limit: 5,
					diversity: "off",
				});

				expect(result.total_count).toBe(1);
				expect(result.results[0].content).toContain("Cluster One");
				expect(result.results[0].content).toContain("Cluster Four");
			} finally {
				rmSync(projectDir, { recursive: true, force: true });
			}
		});

		it("adaptive mode prefers AST sibling methods over unrelated nearby classes", async () => {
			const projectDir = mkdtempSync(join(tmpdir(), "pk-adaptive-ast-"));
			try {
				vi.stubEnv("PI_KNOWLEDGE_ADAPTIVE_NEIGHBOR_TARGET", "2");
				const filler = "x".repeat(3_000);
				writeFileSync(
					join(projectDir, "auth.ts"),
					[
						"export class AuthenticationService {",
						`  authenticate(): string { return "AuthSiblingToken ${filler}"; }`,
						`  refreshToken(): string { return "RefreshAdaptiveToken ${filler}"; }`,
						"}",
						"export class UnrelatedService {",
						`  unrelated(): string { return "UnrelatedNearbyToken ${filler}"; }`,
						"}",
					].join("\n"),
				);

				await engine.add(projectDir, "Adaptive AST");
				const result = await engine.search("RefreshAdaptiveToken", {
					mode: "adaptive",
					limit: 1,
					diversity: "off",
				});

				expect(result.results[0].content).toContain("RefreshAdaptiveToken");
				expect(result.results[0].content).toContain("AuthSiblingToken");
				expect(result.results[0].content).not.toContain("UnrelatedNearbyToken");
				expect(result.results[0].provenance?.source_chunk_ids?.length).toBe(2);
			} finally {
				rmSync(projectDir, { recursive: true, force: true });
			}
		});

		it("adaptive mode falls back to neighbor scoring when metadata is invalid", async () => {
			const projectDir = mkdtempSync(join(tmpdir(), "pk-adaptive-invalid-meta-"));
			try {
				writeFileSync(
					join(projectDir, "guide.md"),
					[
						"# Invalid Metadata Seed",
						"InvalidMetaSeedToken explains the indexed adaptive fallback trigger.",
						"# Invalid Metadata Neighbor",
						"InvalidMetaNeighborToken explains nearby context that should still be selected.",
					].join("\n\n"),
				);

				await engine.add(projectDir, "Adaptive Invalid Metadata");
				const db = openDatabase(TEST_DIR);
				try {
					const kbId = engine.list().find((kb) => kb.name === "Adaptive Invalid Metadata")?.id ?? "";
					for (const chunk of getChunksByKB(db, kbId)) {
						db.prepare("UPDATE chunks SET metadata_json = ? WHERE id = ?").run("{invalid-json", chunk.id);
					}
				} finally {
					db.close();
				}

				const result = await engine.search("InvalidMetaSeedToken", { mode: "adaptive", limit: 1 });

				expect(result.results[0].content).toContain("InvalidMetaSeedToken");
				expect(result.results[0].content).toContain("InvalidMetaNeighborToken");
			} finally {
				rmSync(projectDir, { recursive: true, force: true });
			}
		});

		it("adaptive mode applies neighbor and character hard caps", async () => {
			const projectDir = mkdtempSync(join(tmpdir(), "pk-adaptive-caps-"));
			try {
				vi.stubEnv("PI_KNOWLEDGE_ADAPTIVE_NEIGHBOR_TARGET", "1");
				vi.stubEnv("PI_KNOWLEDGE_ADAPTIVE_MAX_CHARS", "1000");
				const filler = "x".repeat(3_000);
				writeFileSync(
					join(projectDir, "auth.ts"),
					[
						"export class AuthenticationService {",
						`  authenticate(): string { return "CapSiblingToken ${filler}"; }`,
						`  refreshToken(): string { return "CapSeedToken ${filler}"; }`,
						"}",
					].join("\n"),
				);

				await engine.add(projectDir, "Adaptive Caps");
				const result = await engine.search("CapSeedToken", { mode: "adaptive", limit: 1 });

				expect(result.results[0].content).toContain("CapSeedToken");
				expect(result.results[0].content.length).toBeLessThanOrEqual(1_000);
				expect(result.results[0].provenance?.source_chunk_ids).toHaveLength(1);
			} finally {
				rmSync(projectDir, { recursive: true, force: true });
			}
		});

		it("search can use indexed file context after rebuild", async () => {
			const projectDir = mkdtempSync(join(tmpdir(), "pk-contextual-index-"));
			try {
				mkdirSync(join(projectDir, "docs"), { recursive: true });
				writeFileSync(
					join(projectDir, "docs", "billing-refunds.md"),
					"## Policy\n\nContextualIndexToken explains the approval workflow and operational guardrails.",
				);

				await engine.add(projectDir, "Contextual Index");
				const result = await engine.search("billing refunds approval workflow", {
					mode: "fast",
					limit: 1,
					diversity: "off",
				});

				expect(result.results[0].content).toContain("ContextualIndexToken");
				expect(result.results[0].file_path).toBe("docs/billing-refunds.md");
			} finally {
				rmSync(projectDir, { recursive: true, force: true });
			}
		});

		it("accepts common file type aliases in filters", async () => {
			const projectDir = mkdtempSync(join(tmpdir(), "pk-file-type-alias-"));
			try {
				writeFileSync(
					join(projectDir, "README.md"),
					"## Alias\n\nFileTypeAliasToken explains markdown filter aliases and retrieval behavior.",
				);

				await engine.add(projectDir, "File Type Alias");
				const result = await engine.search("FileTypeAliasToken", {
					mode: "fast",
					filters: { file_type: "md" },
				});

				expect(result.total_count).toBeGreaterThan(0);
				expect(result.results.every((r) => r.file_type === "markdown")).toBe(true);
			} finally {
				rmSync(projectDir, { recursive: true, force: true });
			}
		});

		it("keeps broad recall for filtered source file searches", async () => {
			const projectDir = mkdtempSync(join(tmpdir(), "pk-go-filter-recall-"));
			try {
				mkdirSync(join(projectDir, "bot"), { recursive: true });
				for (let i = 0; i < 45; i++) {
					writeFileSync(
						join(projectDir, "bot", `handler_${i}.go`),
						[
							"package bot",
							`func DiscordBotHandler${i}() string {`,
							'  return "GoFilterRecallToken discord bot command handler manager workflow"',
							"}",
						].join("\n"),
					);
				}

				await engine.add(projectDir, "Go Filter Recall");
				const result = await engine.search("discord bot", {
					mode: "hybrid",
					limit: 50,
					filters: { file_type: "go" },
					diversity: "strong",
				});

				expect(result.total_count).toBeGreaterThanOrEqual(40);
				expect(result.results.every((r) => r.file_type === "go")).toBe(true);
			} finally {
				rmSync(projectDir, { recursive: true, force: true });
			}
		});

		it("hybrid mode returns no results when there is no lexical anchor", async () => {
			await engine.add("Relevant content about authentication tokens and command permissions.", "No Garbage");

			const result = await engine.search("zzzxqv blorfwump qqqqnonexistent", {
				mode: "hybrid",
				limit: 5,
			});

			expect(result.total_count).toBe(0);
			expect(result.results).toEqual([]);
			expect(result.miss).toMatchObject({
				reason: "no_retrieval_candidates",
				action: "try_semantic_hybrid",
				retrieved_candidates: 0,
			});
		});

		it("semantic_hybrid mode can return vector-backed results without a lexical anchor", async () => {
			await engine.add("Relevant content about authentication tokens and command permissions.", "Semantic Hybrid");

			const result = await engine.search("zzzxqv blorfwump qqqqnonexistent", {
				mode: "semantic_hybrid",
				limit: 5,
			});

			expect(result.total_count).toBeGreaterThan(0);
			expect(result.results[0]?.kb_name).toBe("Semantic Hybrid");
			expect(result.mode_used).toBe("semantic_hybrid");
		});

		it("hybrid mode suppresses low-confidence garbage queries with one accidental token match", async () => {
			await engine.add(
				"Review examples mention unknown edge cases, reproducible failures, and unrelated diagnostics.",
				"Accidental Match",
			);

			const result = await engine.search("blablabla xyz unknown nonsense", {
				mode: "hybrid",
				limit: 3,
			});

			expect(result.total_count).toBe(0);
			expect(result.results).toEqual([]);
			expect(result.miss).toMatchObject({
				reason: "evidence_filtered",
				action: "try_semantic_hybrid",
			});
			expect(result.miss?.retrieved_candidates).toBeGreaterThan(0);
			expect(result.miss?.threshold_candidates).toBeGreaterThan(0);
			expect(result.miss?.eligible_candidates).toBe(0);
		});

		it("distinguishes score-threshold rejection from lexical evidence rejection", async () => {
			vi.stubEnv("PI_KNOWLEDGE_MIN_HYBRID_SCORE", "1");
			await engine.add("A focused document about authentication permissions.", "Threshold");

			const result = await engine.search("unrelated conceptual wording", {
				mode: "semantic_hybrid",
				limit: 3,
			});

			expect(result.miss).toMatchObject({
				reason: "threshold_filtered",
				action: "rephrase",
				threshold_candidates: 0,
			});
			expect(result.miss?.retrieved_candidates).toBeGreaterThan(0);
			expect(result.miss?.eligible_candidates).toBe(0);
		});

		it("distinguishes metadata filters from retrieval gates", async () => {
			await engine.add("MetadataFilterToken source text for filter classification.", "Metadata Filter");

			const result = await engine.search("MetadataFilterToken", {
				mode: "fast",
				filters: { path_pattern: "missing/path" },
			});

			expect(result.miss).toMatchObject({
				reason: "metadata_filtered",
				action: "relax_filter",
				path_pattern: "missing/path",
			});
			expect(result.miss?.retrieved_candidates).toBeGreaterThan(0);
			expect(result.miss?.threshold_candidates).toBeGreaterThan(0);
			expect(result.miss?.eligible_candidates).toBeGreaterThan(0);
			expect(result.miss?.filtered_candidates).toBe(0);
		});

		it("boosts small modules when the query names their path", async () => {
			const projectDir = mkdtempSync(join(tmpdir(), "pk-small-module-"));
			try {
				mkdirSync(join(projectDir, "stt"), { recursive: true });
				writeFileSync(
					join(projectDir, "stt", "stt.go"),
					[
						"package stt",
						"func TranscribeAudio() string {",
						'  return "SmallModuleToken speech transcription command pipeline"',
						"}",
					].join("\n"),
				);
				writeFileSync(
					join(projectDir, "README.md"),
					"## Speech\n\nSmallModuleToken speech transcription command pipeline overview.",
				);

				await engine.add(projectDir, "Small Module");
				const result = await engine.search("stt speech transcription command", {
					mode: "hybrid",
					limit: 2,
					diversity: "strong",
				});

				expect(result.results[0].file_path).toBe("stt/stt.go");
			} finally {
				rmSync(projectDir, { recursive: true, force: true });
			}
		});

		it("ranks a named small source module above overview documentation", async () => {
			const projectDir = mkdtempSync(join(tmpdir(), "pk-stt-module-"));
			try {
				mkdirSync(join(projectDir, "stt"), { recursive: true });
				writeFileSync(
					join(projectDir, "stt", "stt.go"),
					[
						"package stt",
						"type Provider interface {",
						"  SpeechToTextProvider() string",
						"}",
						"func NewProvider() Provider {",
						'  _ = "STT speech to text provider"',
						"  return nil",
						"}",
					].join("\n"),
				);
				writeFileSync(
					join(projectDir, "README.md"),
					"## STT Providers\n\nSTT speech to text provider setup table and feature overview.",
				);

				await engine.add(projectDir, "STT Module");
				const result = await engine.search("STT speech to text provider", {
					mode: "hybrid",
					limit: 2,
					diversity: "strong",
				});

				expect(result.results[0].file_path).toBe("stt/stt.go");
			} finally {
				rmSync(projectDir, { recursive: true, force: true });
			}
		});

		it("prefers implementation files over tests unless the query asks for tests", async () => {
			const projectDir = mkdtempSync(join(tmpdir(), "pk-impl-before-test-"));
			try {
				writeFileSync(
					join(projectDir, "error.go"),
					[
						"package app",
						"func HandleError() error {",
						'  _ = "ErrorHandlingToken error handling retry classification"',
						"  return nil",
						"}",
					].join("\n"),
				);
				writeFileSync(
					join(projectDir, "error_test.go"),
					[
						"package app",
						"func TestHandleError() {",
						'  _ = "ErrorHandlingToken error handling retry classification"',
						"}",
					].join("\n"),
				);

				await engine.add(projectDir, "Implementation Priority");
				const implementation = await engine.search("ErrorHandlingToken error handling", {
					mode: "hybrid",
					limit: 2,
					diversity: "strong",
				});
				expect(implementation.results[0].file_path).toBe("error.go");

				const tests = await engine.search("ErrorHandlingToken error handling test", {
					mode: "hybrid",
					limit: 2,
					diversity: "strong",
				});
				expect(tests.results[0].file_path).toBe("error_test.go");
			} finally {
				rmSync(projectDir, { recursive: true, force: true });
			}
		});

		it("keeps a core errors implementation ahead of broad error-heavy files", async () => {
			const projectDir = mkdtempSync(join(tmpdir(), "pk-error-core-"));
			try {
				mkdirSync(join(projectDir, "bot"), { recursive: true });
				mkdirSync(join(projectDir, "acp"), { recursive: true });
				writeFileSync(
					join(projectDir, "bot", "errors.go"),
					[
						"package bot",
						"func FormatError() string {",
						'  return "error handling logging commandError user-facing error formatting"',
						"}",
					].join("\n"),
				);
				writeFileSync(
					join(projectDir, "bot", "errors_test.go"),
					[
						"package bot",
						"func TestFormatError() {",
						'  _ = "error handling logging commandError errors.New expected output"',
						"}",
					].join("\n"),
				);
				writeFileSync(
					join(projectDir, "acp", "agent.go"),
					[
						"package acp",
						"func wrapHandshakeError() string {",
						'  return "handshake error wrapping error handling logging transport error"',
						"}",
					].join("\n"),
				);

				await engine.add(projectDir, "Error Core");
				const result = await engine.search("error handling logging", {
					mode: "hybrid",
					limit: 3,
					diversity: "strong",
				});

				expect(result.results[0].file_path).toBe("bot/errors.go");
				expect(result.results.findIndex((r) => r.file_path === "bot/errors_test.go")).toBeGreaterThan(0);
			} finally {
				rmSync(projectDir, { recursive: true, force: true });
			}
		});

		it("demotes localization catalogs for implementation-oriented queries", async () => {
			const projectDir = mkdtempSync(join(tmpdir(), "pk-locale-demotion-"));
			try {
				mkdirSync(join(projectDir, "channel"), { recursive: true });
				mkdirSync(join(projectDir, "locale", "lang"), { recursive: true });
				writeFileSync(
					join(projectDir, "channel", "memory.go"),
					[
						"package channel",
						"func ManageMemoryContext() string {",
						'  return "LocaleDemotionToken memory context management implementation"',
						"}",
					].join("\n"),
				);
				writeFileSync(
					join(projectDir, "locale", "lang", "en.json"),
					JSON.stringify({
						memory_context_management: "LocaleDemotionToken memory context management translation message labels",
					}),
				);

				await engine.add(projectDir, "Locale Demotion");
				const implementation = await engine.search("LocaleDemotionToken memory context management", {
					mode: "hybrid",
					limit: 2,
					diversity: "strong",
				});
				expect(implementation.results[0].file_path).toBe("channel/memory.go");

				const localization = await engine.search("LocaleDemotionToken memory context translation message", {
					mode: "hybrid",
					limit: 2,
					diversity: "strong",
				});
				expect(localization.results[0].file_path).toBe("locale/lang/en.json");
			} finally {
				rmSync(projectDir, { recursive: true, force: true });
			}
		});

		it("interleaves files so README-like documents do not dominate hybrid results", async () => {
			const projectDir = mkdtempSync(join(tmpdir(), "pk-file-interleave-"));
			try {
				writeFileSync(
					join(projectDir, "README.md"),
					[
						"# Commands",
						"InterleaveToken default member permissions command visibility manage channels.",
						"## Usage",
						"InterleaveToken default member permissions command visibility manage channels.",
						"## Notes",
						"InterleaveToken default member permissions command visibility manage channels.",
					].join("\n\n"),
				);
				mkdirSync(join(projectDir, "bot"), { recursive: true });
				writeFileSync(
					join(projectDir, "bot", "interaction_policy.go"),
					[
						"package bot",
						"func commandDefaultMemberPermissions() {",
						'  _ = "InterleaveToken default member permissions command visibility manage channels"',
						"}",
					].join("\n"),
				);
				writeFileSync(
					join(projectDir, "bot", "handler_test.go"),
					[
						"package bot",
						"func TestSlashCommandsApplyVisibilityAndPermissionPolicy() {",
						'  _ = "InterleaveToken default member permissions command visibility manage channels"',
						"}",
					].join("\n"),
				);

				await engine.add(projectDir, "File Interleave");
				const result = await engine.search("InterleaveToken default member permissions command visibility", {
					mode: "hybrid",
					limit: 3,
					diversity: "strong",
				});

				expect(new Set(result.results.map((r) => r.file_path)).size).toBeGreaterThan(1);
			} finally {
				rmSync(projectDir, { recursive: true, force: true });
			}
		});

		it("skips knowledge bases that are still indexing", async () => {
			await engine.add("Indexing status content about SkipIndexingToken and partial rebuilds.", "Partial");
			const [{ id }] = engine.list();
			const db = openDatabase(TEST_DIR);
			try {
				db.prepare("UPDATE knowledge_bases SET status = 'indexing', updated_at = ? WHERE id = ?").run(Date.now(), id);
			} finally {
				db.close();
			}

			const result = await engine.search("SkipIndexingToken", { mode: "hybrid" });
			expect(result.total_count).toBe(0);
			expect(result.warnings?.[0]).toContain('"Partial" is indexing');
			expect(result.miss).toMatchObject({
				reason: "no_searchable_knowledge_bases",
				action: "wait_for_indexing",
				skipped_kbs: [{ name: "Partial", status: "indexing" }],
			});
		});
		it("does not attribute a scoped miss to an unrelated indexing knowledge base", async () => {
			await engine.add("Ready scope content about ScopedReadyToken.", "Ready Scope");
			await engine.add("Unrelated indexing content.", "Unrelated");
			const unrelated = engine.list().find((kb) => kb.name === "Unrelated");
			if (!unrelated) throw new Error("Expected unrelated knowledge base");
			const db = openDatabase(TEST_DIR);
			try {
				db.prepare("UPDATE knowledge_bases SET status = 'indexing', updated_at = ? WHERE id = ?").run(
					Date.now(),
					unrelated.id,
				);
			} finally {
				db.close();
			}

			const result = await engine.search("MissingScopedToken", {
				mode: "fast",
				kb_id: "Ready Scope",
			});

			expect(result.miss).toMatchObject({
				reason: "no_retrieval_candidates",
				searched_kbs: [{ name: "Ready Scope", status: "ready" }],
				skipped_kbs: [],
			});
		});

		it("auto mode selects exact lookup and reports mode used", async () => {
			await engine.add("Exact lookup content about AutoModeToken and command configuration.", "Auto");

			const result = await engine.search("AutoModeToken", { mode: "auto", limit: 1 });

			expect(result.total_count).toBeGreaterThan(0);
			expect(result.mode_used).toBe("fast");
			expect(result.retry_modes).toEqual([]);
		});

		it("auto mode retries alternate modes before returning no results", async () => {
			await engine.add("Retry mode content about billing configuration and project setup.", "Auto Retry");

			const result = await engine.search("zzzzzzzz nonexistent unmatched query", { mode: "auto", limit: 1 });

			expect(result.total_count).toBe(0);
			expect(result.retry_modes?.length).toBeGreaterThan(0);
			const attempts = result.miss?.attempts ?? [];
			expect(attempts.map((attempt) => attempt.mode)).toEqual(["hybrid", "fast", "semantic"]);
			expect(new Set([result.mode_used, ...(result.retry_modes ?? [])])).toEqual(
				new Set(attempts.map((attempt) => attempt.mode)),
			);
			expect(attempts.find((attempt) => attempt.mode === result.mode_used)?.reason).toBe(result.miss?.reason);
			expect(result.miss?.action).not.toBe("try_semantic");
		});
	});

	describe("diagnostics", () => {
		it("detects stale single-file knowledge bases", async () => {
			const filePath = join(TEST_DIR, "single.txt");
			mkdirSync(TEST_DIR, { recursive: true });
			writeFileSync(filePath, "Single file content about authentication tokens and sessions.");
			await engine.add(filePath, "SingleFile");

			writeFileSync(filePath, "Updated single file content about authentication tokens and sessions.");
			const future = new Date(Date.now() + 5_000);
			utimesSync(filePath, future, future);

			const [diagnostic] = engine.diagnose();
			expect(diagnostic.stale_files).toContain(filePath);
			expect(diagnostic.orphan_files).toEqual([]);
		});

		it("clears stale diagnostics after unchanged content is reverified", async () => {
			const projectDir = mkdtempSync(join(tmpdir(), "pk-touch-update-"));
			try {
				const filePath = join(projectDir, "note.txt");
				writeFileSync(filePath, "Stable content identity must survive metadata-only source changes.");
				const { kb } = await engine.add(projectDir, "Touch Update");
				const beforeDb = openDatabase(TEST_DIR);
				const [beforeChunk] = getChunksByKB(beforeDb, kb.id);
				beforeDb.close();
				if (!beforeChunk) throw new Error("Missing indexed chunk");

				const touchedAt = new Date(Date.now() + 5_000);
				utimesSync(filePath, touchedAt, touchedAt);
				expect(engine.diagnose()[0]?.stale_files).toEqual(["note.txt"]);

				const result = await engine.update("Touch Update");
				const afterDb = openDatabase(TEST_DIR);
				const [afterChunk] = getChunksByKB(afterDb, kb.id);
				afterDb.close();

				expect(result).toMatchObject({ added: 0, removed: 0, unchanged: 1 });
				expect(afterChunk?.indexed_at).toBe(beforeChunk.indexed_at);
				expect(engine.diagnose()[0]?.stale_files).toEqual([]);
				expect((await engine.diagnoseAsync())[0]?.stale_files).toEqual([]);
			} finally {
				rmSync(projectDir, { recursive: true, force: true });
			}
		});

		it("keeps files stale when they change after their verified read but before publication", async () => {
			const projectDir = mkdtempSync(join(tmpdir(), "pk-publish-race-"));
			try {
				const filePath = join(projectDir, "note.txt");
				writeFileSync(filePath, "Published content must match the verified source-file identity.");
				await engine.add(projectDir, "Publication Race");
				let changedBeforePublication = false;

				const result = await engine.update("Publication Race", (message) => {
					if (!changedBeforePublication && message.startsWith("Publishing update:")) {
						changedBeforePublication = true;
						writeFileSync(filePath, "Changed after scanning and before publication.");
					}
				});

				expect(result).toMatchObject({ added: 0, removed: 0, unchanged: 1 });
				expect(changedBeforePublication).toBe(true);
				expect(engine.diagnose()[0]?.stale_files).toEqual(["note.txt"]);
				expect((await engine.diagnoseAsync())[0]?.stale_files).toEqual(["note.txt"]);
			} finally {
				rmSync(projectDir, { recursive: true, force: true });
			}
		});

		it("uses chunk timestamps as a conservative fallback for legacy knowledge bases", async () => {
			const filePath = join(TEST_DIR, "legacy-source-state.txt");
			writeFileSync(filePath, "Legacy source freshness remains conservative until the next successful update.");
			const { kb } = await engine.add(filePath, "Legacy Source State");
			const db = openDatabase(TEST_DIR);
			try {
				db.prepare("DELETE FROM verified_source_files WHERE kb_id = ?").run(kb.id);
				db.prepare("UPDATE chunks SET indexed_at = ? WHERE kb_id = ?").run(Date.now() - 60_000, kb.id);
			} finally {
				db.close();
			}
			const touchedAt = new Date(Date.now() + 5_000);
			utimesSync(filePath, touchedAt, touchedAt);

			expect(engine.diagnose()[0]?.stale_files).toEqual([filePath]);
			expect((await engine.diagnoseAsync())[0]?.stale_files).toEqual([filePath]);
		});

		it("detects stale indexing state left behind by interrupted runs", async () => {
			await engine.add("Interrupted indexing content about status diagnostics and recovery.", "Interrupted");
			const [{ id }] = engine.list();
			const db = openDatabase(TEST_DIR);
			try {
				db.prepare("UPDATE knowledge_bases SET status = 'indexing', updated_at = ? WHERE id = ?").run(
					Date.now() - 15 * 60 * 1000,
					id,
				);
			} finally {
				db.close();
			}

			const [diagnostic] = engine.diagnose();
			expect(diagnostic.status).toBe("indexing");
			expect(diagnostic.stuck_indexing).toBe(true);
		});

		it("doctor reports actionable health issues", async () => {
			await engine.add("Doctor content about health diagnostics and recovery.", "Doctor");
			const [{ id }] = engine.list();
			const db = openDatabase(TEST_DIR);
			try {
				db.prepare("UPDATE knowledge_bases SET status = 'indexing', updated_at = ? WHERE id = ?").run(
					Date.now() - 15 * 60 * 1000,
					id,
				);
			} finally {
				db.close();
			}

			const report = engine.doctor();

			expect(report.health_score).toBeLessThan(100);
			expect(report.issues.some((issue) => issue.severity === "blocking")).toBe(true);
			expect(report.issues.some((issue) => issue.action.includes("remove and rebuild"))).toBe(true);
		});
		it("reports and clears the legacy embedding-budget migration action", async () => {
			const filePath = join(TEST_DIR, "legacy-budget.txt");
			writeFileSync(filePath, "Legacy embedding budget content that remains updateable from its source file.");
			const { kb } = await engine.add(filePath, "Legacy Budget");
			const db = openDatabase(TEST_DIR);
			try {
				db.prepare("UPDATE knowledge_bases SET source_options = NULL WHERE id = ?").run(kb.id);
			} finally {
				db.close();
			}

			const legacyReport = engine.doctor();
			const legacyIssue = legacyReport.issues.find(
				(issue) => issue.kb_name === "Legacy Budget" && issue.action_code === "reindex_for_embedding_budget",
			);
			expect(legacyIssue?.severity).toBe("warning");
			expect(legacyIssue?.action).toContain("knowledge_update");

			await engine.update("Legacy Budget");
			const updatedKB = engine.list().find((item) => item.id === kb.id);
			const updatedOptions = JSON.parse(updatedKB?.source_options ?? "{}") as { embedding_input_policy?: number };
			const updatedReport = engine.doctor();

			expect(updatedOptions.embedding_input_policy).toBe(CURRENT_EMBEDDING_INPUT_POLICY);
			expect(
				updatedReport.issues.some(
					(issue) => issue.kb_name === "Legacy Budget" && issue.action_code === "reindex_for_embedding_budget",
				),
			).toBe(false);
		});

		it("surfaces persistent scanner failures in async status and doctor diagnostics", async () => {
			const projectDir = mkdtempSync(join(tmpdir(), "pk-diagnostic-scan-error-"));
			try {
				writeFileSync(join(projectDir, "source.ts"), "export const DiagnosticScanToken = true;");
				await engine.add(projectDir, "Diagnostic Scan Error");
				writeFileSync(join(projectDir, ".gitignore"), "x".repeat(1024 * 1024 + 1));

				const snapshot = await engine.statusSnapshotAsync();
				const diagnostic = snapshot.diagnostics.find((item) => item.kb_name === "Diagnostic Scan Error");
				const report = await engine.doctorAsync();

				expect(diagnostic?.coverage_percent).toBe(0);
				expect(diagnostic?.scan_error).toContain("Scan configuration exceeds");
				expect(
					report.issues.some(
						(issue) => issue.kb_name === "Diagnostic Scan Error" && issue.action_code === "check_source",
					),
				).toBe(true);
			} finally {
				rmSync(projectDir, { recursive: true, force: true });
			}
		});
	});

	describe("import/export", () => {
		it("removes partially created KBs when import fails", async () => {
			const inputPath = join(TEST_DIR, "bad.jsonl");
			mkdirSync(TEST_DIR, { recursive: true });
			writeFileSync(inputPath, `${JSON.stringify({ name: "Bad Import" })}\n{not json}\n`);

			await expect(engine.importKB(inputPath)).rejects.toThrow();
			expect(engine.list()).toEqual([]);
		});

		it("rejects oversized imported knowledge-base metadata before persistence", async () => {
			const oversizedName = join(TEST_DIR, "oversized-name.jsonl");
			const oversizedDescription = join(TEST_DIR, "oversized-description.jsonl");
			writeFileSync(oversizedName, `${JSON.stringify({ name: "x".repeat(513) })}\n`);
			writeFileSync(
				oversizedDescription,
				`${JSON.stringify({ name: "Bounded Import", description: "x".repeat(4 * 1024 + 1) })}\n`,
			);

			await expect(engine.importKB(oversizedName)).rejects.toThrow("name exceeds");
			await expect(engine.importKB(oversizedDescription)).rejects.toThrow("description exceeds");
			expect(engine.list()).toEqual([]);
		});

		it("rejects malformed and oversized imported chunk fields before embedding", async () => {
			const oversizedMetadata = join(TEST_DIR, "oversized-chunk-metadata.jsonl");
			const malformedField = join(TEST_DIR, "malformed-chunk-field.jsonl");
			const base = {
				content: "bounded content",
				file_path: "import.md",
				file_type: "markdown",
				start_line: 1,
				end_line: 1,
			};
			writeFileSync(
				oversizedMetadata,
				[
					JSON.stringify({ name: "Oversized Chunk Metadata" }),
					JSON.stringify({ ...base, metadata_json: JSON.stringify({ heading: "x".repeat(8 * 1024 + 1) }) }),
				].join("\n"),
			);
			writeFileSync(
				malformedField,
				[JSON.stringify({ name: "Malformed Chunk Field" }), JSON.stringify({ ...base, file_path: 42 })].join("\n"),
			);

			await expect(engine.importKB(oversizedMetadata)).rejects.toThrow("embedding metadata exceeds");
			await expect(engine.importKB(malformedField)).rejects.toThrow("file_path must be a string");
			expect(engine.list()).toEqual([]);
		});

		it("enforces daemon filesystem roots again at engine operation time", async () => {
			const allowedRoot = join(TEST_DIR, "allowed");
			const outsideInput = join(TEST_DIR, "outside.jsonl");
			mkdirSync(allowedRoot, { recursive: true });
			writeFileSync(outsideInput, `${JSON.stringify({ name: "Outside Import" })}\n`);

			await expect(
				engine.importKB(outsideInput, undefined, undefined, {
					allowedRoots: [allowedRoot],
					allowNetwork: false,
				}),
			).rejects.toThrow("outside the allowed filesystem roots");
			expect(engine.list()).toEqual([]);
		});

		it.skipIf(process.platform === "win32")(
			"rejects symlink import sources without creating a knowledge base",
			async () => {
				const target = join(TEST_DIR, "import-target.jsonl");
				const link = join(TEST_DIR, "import-link.jsonl");
				writeFileSync(target, `${JSON.stringify({ name: "Symlink Import" })}\n`);
				symlinkSync(target, link);

				await expect(engine.importKB(link)).rejects.toThrow("non-symlink file");
				expect(engine.list()).toEqual([]);
			},
		);

		it("blocks clear while import is in flight", async () => {
			const inputPath = join(TEST_DIR, "guarded-import.jsonl");
			mkdirSync(TEST_DIR, { recursive: true });
			writeFileSync(
				inputPath,
				[
					JSON.stringify({ name: "Guarded Import" }),
					JSON.stringify({
						content: "Imported content about guarded lifecycle mutations.",
						file_path: "import.md",
						file_type: "markdown",
						start_line: 1,
						end_line: 1,
					}),
				].join("\n"),
			);

			const importRun = engine.importKB(inputPath);

			expect(() => engine.clear()).toThrow(MutationBusyError);
			await importRun;
			expect(engine.list()).toHaveLength(1);
		});

		it("blocks remove while import is in flight", async () => {
			const inputPath = join(TEST_DIR, "guarded-remove-import.jsonl");
			mkdirSync(TEST_DIR, { recursive: true });
			writeFileSync(
				inputPath,
				[
					JSON.stringify({ name: "Guarded Remove Import" }),
					JSON.stringify({
						content: "Imported content about guarded remove lifecycle mutations.",
						file_path: "import.md",
						file_type: "markdown",
						start_line: 1,
						end_line: 1,
					}),
				].join("\n"),
			);

			const importRun = engine.importKB(inputPath);

			expect(() => engine.remove("Guarded Remove Import")).toThrow(MutationBusyError);
			await importRun;
			expect(engine.list()).toHaveLength(1);
		});

		it("splits oversized imported chunks before embedding without losing their tail", async () => {
			const inputPath = join(TEST_DIR, "oversized-import.jsonl");
			mkdirSync(TEST_DIR, { recursive: true });
			writeFileSync(
				inputPath,
				[
					JSON.stringify({ name: "Oversized Import" }),
					JSON.stringify({
						content: `ImportedStart${"需要完整保留的匯入文件內容".repeat(300)}ImportedTailBudgetToken`,
						file_path: "imported-long.txt",
						file_type: "text",
						start_line: 1,
						end_line: 1,
					}),
				].join("\n"),
			);

			const { kb, chunkCount } = await engine.importKB(inputPath);
			const result = await engine.search("ImportedTailBudgetToken", { mode: "fast", kb_id: kb.id });

			expect(chunkCount).toBeGreaterThan(1);
			expect(result.total_count).toBe(1);
		});

		it("rejects imports that would duplicate an existing knowledge base name", async () => {
			await engine.add("Existing import name content about authentication tokens.", "Import Duplicate");
			const inputPath = join(TEST_DIR, "duplicate-import.jsonl");
			writeFileSync(inputPath, `${JSON.stringify({ name: "Import Duplicate" })}\n`);

			await expect(engine.importKB(inputPath)).rejects.toThrow('Knowledge base "Import Duplicate" already exists');
		});

		it("imports exported KBs as portable text sources", async () => {
			await engine.add("Portable import export content about authentication tokens and sessions.", "Portable");
			const outputPath = join(TEST_DIR, "portable.jsonl");
			await engine.exportKB("Portable", outputPath);
			engine.clear();

			const { kb } = await engine.importKB(outputPath);
			expect(kb.source_type).toBe("text");
			expect(kb.source_path).toBeNull();
		});

		it("blocks remove while export is in flight", async () => {
			await engine.add("Export guard content about authentication tokens and sessions.", "Export Guard");
			const outputPath = join(TEST_DIR, "export-guard.jsonl");
			const exportRun = engine.exportKB("Export Guard", outputPath);

			expect(() => engine.remove("Export Guard")).toThrow(MutationBusyError);
			await exportRun;
			expect(existsSync(outputPath)).toBe(true);
		});

		it("refuses to overwrite an existing export file", async () => {
			await engine.add("Export no-clobber content about authentication tokens.", "Export No Clobber");
			const outputPath = join(TEST_DIR, "existing-export.jsonl");
			writeFileSync(outputPath, "existing user export\n");

			await expect(engine.exportKB("Export No Clobber", outputPath)).rejects.toThrow(
				"Refusing to overwrite existing file",
			);
			expect(readFileSync(outputPath, "utf-8")).toBe("existing user export\n");
		});

		it("keeps an existing export file when cancellation arrives after the final chunk progress", async () => {
			const projectDir = mkdtempSync(join(tmpdir(), "pk-export-final-cancel-"));
			try {
				for (let i = 0; i < 64; i++) {
					writeFileSync(
						join(projectDir, `doc-${i}.txt`),
						`Final export cancel document ${i} about ExportFinalCancelToken stable indexing. `.repeat(3),
					);
				}
				await engine.add(projectDir, "Export Final Cancel");
				const outputPath = join(TEST_DIR, "cancelled-final-export.jsonl");
				const controller = new AbortController();
				const updates: string[] = [];

				await expect(
					engine.exportKB("Export Final Cancel", outputPath, controller.signal, (message) => {
						updates.push(message);
						if (message === "Exported 64/64 chunks...") controller.abort();
					}),
				).rejects.toThrow("Cancelled");

				expect(updates).toEqual(["Exported 64/64 chunks..."]);
				expect(existsSync(outputPath)).toBe(false);
			} finally {
				rmSync(projectDir, { recursive: true, force: true });
			}
		});
	});

	describe("dispose lifecycle", () => {
		it("waits for active mutations but rejects new mutations after shutdown starts", async () => {
			const addRun = engine.add("Active dispose guard content about authentication tokens.", "Dispose Active");
			const disposeRun = engine.dispose({ disposeModels: false });

			await expect(engine.add("Late add content.", "Late Add")).rejects.toThrow("Knowledge engine is shutting down");
			await expect(engine.update("Dispose Active")).rejects.toThrow("Knowledge engine is shutting down");
			await expect(engine.importKB(join(TEST_DIR, "missing.jsonl"))).rejects.toThrow(
				"Knowledge engine is shutting down",
			);
			expect(() => engine.remove("Dispose Active")).toThrow("Knowledge engine is shutting down");
			expect(() => engine.clear()).toThrow("Knowledge engine is shutting down");

			await addRun;
			await disposeRun;
			engine = new KnowledgeEngine();
			await engine.initialize(TEST_DIR);
		});
	});
});

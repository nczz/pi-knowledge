#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const MIN_VERSION = "0.35.0";
const LAST_MARIOZECHNER_VERSION = "0.73.1";
const MAX_VERSION = "1.10.0";
const LEGACY_PACKAGE = "@mariozechner/pi-coding-agent";
const CURRENT_PACKAGE = "@earendil-works/pi-coding-agent";
const KNOWN_UNLOADABLE_RELEASES = new Map([
	["0.70.3", "the published package imports missing src/utils/paths.js before any extension can load"],
]);
const COMPANION_PACKAGES = {
	[LEGACY_PACKAGE]: ["@mariozechner/pi-agent-core", "@mariozechner/pi-ai", "@mariozechner/pi-tui"],
	[CURRENT_PACKAGE]: [
		"@earendil-works/chord",
		"@earendil-works/pi-agent-core",
		"@earendil-works/pi-ai",
		"@earendil-works/pi-client",
		"@earendil-works/pi-codemode",
		"@earendil-works/pi-mcp",
		"@earendil-works/pi-protocol",
		"@earendil-works/pi-schema",
		"@earendil-works/pi-server",
		"@earendil-works/pi-tui",
	],
};
const EXPECTED_TOOLS = [
	"knowledge_add",
	"knowledge_clear",
	"knowledge_configure",
	"knowledge_doctor",
	"knowledge_export",
	"knowledge_import",
	"knowledge_plan",
	"knowledge_remove",
	"knowledge_search",
	"knowledge_show",
	"knowledge_status",
	"knowledge_symbol_search",
	"knowledge_update",
].sort();
const BOUNDARY_VERSIONS = [
	"0.35.0", // First unified Pi extension API; append-only prompt hook and legacy execute order.
	"0.39.0", // First replacement-style systemPrompt hook.
	"0.50.0", // Last release before AbortSignal moved to the third execute argument.
	"0.51.0", // First current execute argument order.
	"0.70.3", // Published package is upstream-unloadable before extension loading.
	"0.73.1", // Last @mariozechner package release.
	"0.74.0", // First @earendil-works package release.
	"0.74.2", // Maintained Node 20 compatibility line.
	"0.80.1", // Historical workspace companions must stay on the same patch release.
	"0.85.0", // Loader requires the separately published pi-server workspace package.
	"0.87.1", // Bundled CLI layout and cached extension loader.
	"0.99.2", // Last 0.x release.
	"1.0.0", // First stable major release.
	"1.10.0", // Current maintained maximum.
];
const SCRIPT_PATH = fileURLToPath(import.meta.url);
const REPOSITORY_ROOT = resolve(dirname(SCRIPT_PATH), "../..");
const EXTENSION_PATH = join(REPOSITORY_ROOT, "extension.js");

function compareVersions(left, right) {
	const leftParts = left.split(".").map(Number);
	const rightParts = right.split(".").map(Number);
	for (let index = 0; index < Math.max(leftParts.length, rightParts.length); index++) {
		const difference = (leftParts[index] ?? 0) - (rightParts[index] ?? 0);
		if (difference !== 0) return difference;
	}
	return 0;
}

function packageForVersion(version) {
	return compareVersions(version, LAST_MARIOZECHNER_VERSION) <= 0 ? LEGACY_PACKAGE : CURRENT_PACKAGE;
}

function run(command, args, options = {}) {
	try {
		return execFileSync(command, args, {
			cwd: REPOSITORY_ROOT,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
			...options,
		});
	} catch (error) {
		const stdout = typeof error?.stdout === "string" ? error.stdout : "";
		const stderr = typeof error?.stderr === "string" ? error.stderr : "";
		throw new Error(`${command} ${args.join(" ")} failed\n${stdout}${stderr}`.trim(), { cause: error });
	}
}

function publishedVersions(packageName) {
	const raw = run("npm", ["view", packageName, "versions", "--json"]);
	const versions = JSON.parse(raw);
	if (typeof versions === "string") return [versions];
	if (!Array.isArray(versions) || versions.some((version) => typeof version !== "string")) {
		throw new Error(`Unexpected npm version response for ${packageName}`);
	}
	return versions;
}

function allSupportedVersions() {
	const versions = new Set([...publishedVersions(LEGACY_PACKAGE), ...publishedVersions(CURRENT_PACKAGE)]);
	return [...versions]
		.filter((version) => compareVersions(version, MIN_VERSION) >= 0 && compareVersions(version, MAX_VERSION) <= 0)
		.sort(compareVersions);
}

function availableCompanionVersions() {
	const packages = [...new Set(Object.values(COMPANION_PACKAGES).flat())];
	return new Map(packages.map((packageName) => [packageName, new Set(publishedVersions(packageName))]));
}

function readDefinition(registeredTool) {
	if (registeredTool && typeof registeredTool === "object" && "definition" in registeredTool) {
		return registeredTool.definition;
	}
	return registeredTool;
}

async function checkInstalledHost() {
	const packageDir = process.env.PI_KNOWLEDGE_PI_PACKAGE_DIR;
	const version = process.env.PI_KNOWLEDGE_PI_VERSION;
	if (!packageDir || !version) throw new Error("Missing installed Pi host metadata");

	const manifest = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8"));
	if (manifest.version !== version) {
		throw new Error(`Installed ${manifest.name}@${manifest.version}, expected ${version}`);
	}

	const loaderUrl = pathToFileURL(join(packageDir, "dist/core/extensions/loader.js")).href;
	const { loadExtensions } = await import(loaderUrl);
	const loaded = await loadExtensions([EXTENSION_PATH], REPOSITORY_ROOT);
	if (loaded.errors.length > 0) throw new Error(`Extension load failed: ${JSON.stringify(loaded.errors)}`);
	if (loaded.extensions.length !== 1) throw new Error(`Expected one loaded extension, got ${loaded.extensions.length}`);

	const extension = loaded.extensions[0];
	const toolNames = [...extension.tools.keys()].sort();
	if (JSON.stringify(toolNames) !== JSON.stringify(EXPECTED_TOOLS)) {
		throw new Error(`Unexpected tools: ${JSON.stringify(toolNames)}`);
	}
	for (const toolName of EXPECTED_TOOLS) {
		const definition = readDefinition(extension.tools.get(toolName));
		if (!definition || typeof definition.execute !== "function") {
			throw new Error(`${toolName} has no executable definition`);
		}
		if (!definition.parameters || definition.parameters.type !== "object") {
			throw new Error(`${toolName} does not expose an object JSON Schema`);
		}
	}

	const startHandlers = extension.handlers.get("session_start") ?? [];
	const shutdownHandlers = extension.handlers.get("session_shutdown") ?? [];
	const promptHandlers = extension.handlers.get("before_agent_start") ?? [];
	if (startHandlers.length !== 1 || shutdownHandlers.length !== 1 || promptHandlers.length !== 1) {
		throw new Error(
			`Unexpected lifecycle handlers: start=${startHandlers.length}, shutdown=${shutdownHandlers.length}, prompt=${promptHandlers.length}`,
		);
	}

	await startHandlers[0]({ type: "session_start" }, {});
	const guidance = "Local knowledge tools are available on demand";
	if (compareVersions(version, "0.39.0") < 0) {
		const result = await promptHandlers[0]({ type: "before_agent_start", prompt: "compatibility check" }, {});
		if (typeof result?.systemPromptAppend !== "string" || !result.systemPromptAppend.includes(guidance)) {
			throw new Error(`Append-only prompt hook failed: ${JSON.stringify(result)}`);
		}
		if (result.systemPrompt !== undefined)
			throw new Error("Append-only Pi received an unsupported systemPrompt result");
	} else {
		const result = await promptHandlers[0](
			{ type: "before_agent_start", prompt: "compatibility check", systemPrompt: "base" },
			{},
		);
		if (typeof result?.systemPrompt !== "string" || !result.systemPrompt.includes(guidance)) {
			throw new Error(`Replacement prompt hook failed: ${JSON.stringify(result)}`);
		}
		if (!result.systemPrompt.startsWith("base\n\n")) throw new Error("Pi system prompt prefix was not preserved");
	}

	const remove = readDefinition(extension.tools.get("knowledge_remove"));
	const controller = new AbortController();
	controller.abort();
	let cancellationMessage;
	try {
		if (compareVersions(version, "0.51.0") < 0) {
			await remove.execute("compatibility", { target: "unused", confirm: false }, () => {}, {}, controller.signal);
		} else {
			await remove.execute("compatibility", { target: "unused", confirm: false }, controller.signal, () => {}, {});
		}
	} catch (error) {
		cancellationMessage = error instanceof Error ? error.message : String(error);
	}
	if (cancellationMessage !== "Cancelled") {
		throw new Error(`Cancellation contract failed: ${cancellationMessage ?? "tool resolved"}`);
	}

	await shutdownHandlers[0]({ type: "session_shutdown" }, {});
	process.stdout.write(`${manifest.name}@${version}: load, 13 schemas/tools, prompt, lifecycle, cancellation OK\n`);
}

function checkVersion(workDir, version, companionVersions) {
	const packageName = packageForVersion(version);
	const companions = COMPANION_PACKAGES[packageName]
		.filter((companion) => companionVersions.get(companion)?.has(version))
		.map((companion) => `${companion}@${version}`);
	run("npm", [
		"install",
		"--prefix",
		workDir,
		"--ignore-scripts",
		"--no-audit",
		"--no-fund",
		"--no-save",
		"--package-lock=false",
		`${packageName}@${version}`,
		...companions,
	]);
	const packageDir = join(workDir, "node_modules", ...packageName.split("/"));
	const options = {
		env: {
			...process.env,
			PI_KNOWLEDGE_PI_COMPAT_CHILD: "1",
			PI_KNOWLEDGE_PI_PACKAGE_DIR: packageDir,
			PI_KNOWLEDGE_PI_VERSION: version,
			PI_KNOWLEDGE_WATCH: "false",
			PI_KNOWLEDGE_AUTO_INJECT: "false",
		},
		timeout: 60_000,
	};
	const knownFailure = KNOWN_UNLOADABLE_RELEASES.get(version);
	if (!knownFailure) return { compatible: true, output: run(process.execPath, [SCRIPT_PATH], options) };
	try {
		run(process.execPath, [SCRIPT_PATH], options);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		if (message.includes("ERR_MODULE_NOT_FOUND") && message.includes("src/utils/paths.js")) {
			return {
				compatible: false,
				output: `${packageName}@${version}: upstream package unloadable; ${knownFailure}\n`,
			};
		}
		throw error;
	}
	throw new Error(`${packageName}@${version} unexpectedly loaded; remove it from KNOWN_UNLOADABLE_RELEASES`);
}

function main() {
	const all = process.argv.includes("--all");
	const versions = all ? allSupportedVersions() : BOUNDARY_VERSIONS;
	const companionVersions = availableCompanionVersions();
	const workDir = mkdtempSync(join(tmpdir(), "pi-knowledge-pi-compat-"));
	writeFileSync(join(workDir, "package.json"), '{"private":true,"type":"module"}\n');
	const startedAt = Date.now();
	let compatibleCount = 0;
	try {
		for (const version of versions) {
			const result = checkVersion(workDir, version, companionVersions);
			if (result.compatible) compatibleCount++;
			process.stdout.write(result.output);
		}
	} finally {
		rmSync(workDir, { recursive: true, force: true });
	}
	const elapsedSeconds = ((Date.now() - startedAt) / 1000).toFixed(1);
	const unloadableCount = versions.length - compatibleCount;
	const unloadable = unloadableCount > 0 ? `; ${unloadableCount} known upstream-unloadable` : "";
	process.stdout.write(
		`Pi compatibility ${all ? "full published" : "boundary"} matrix passed: ${compatibleCount} compatible hosts${unloadable} (${MIN_VERSION}–${MAX_VERSION}) in ${elapsedSeconds}s\n`,
	);
}

if (process.env.PI_KNOWLEDGE_PI_COMPAT_CHILD === "1") {
	await checkInstalledHost();
} else {
	main();
}

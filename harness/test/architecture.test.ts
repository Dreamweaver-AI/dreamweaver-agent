import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { isBuiltin } from "node:module";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const sourceRoot = fileURLToPath(new URL("../src/", import.meta.url));
const coreRoot = fileURLToPath(new URL("../../core/src/", import.meta.url));
const allowed: Record<string, readonly string[]> = {
  contract: [],
  persistence: ["contract"],
  message: ["contract", "persistence"],
  evolution: ["contract", "persistence"],
  capacity: ["contract", "persistence", "evolution"],
  execution: ["contract", "persistence", "message", "capacity", "evolution", "core"],
  facade: ["contract", "persistence", "message", "capacity", "evolution", "execution"],
};

function within(root: string, path: string): boolean {
  const name = relative(root, path);
  return !isAbsolute(name) && name !== ".." && !name.startsWith(`..${sep}`);
}

function owner(path: string): string | undefined {
  if (within(coreRoot, path)) return "core";
  if (!within(sourceRoot, path)) return undefined;
  const name = relative(sourceRoot, path).split(sep).join("/");
  if (["index.ts", "index.js", "bootstrap.ts", "bootstrap.js", "runtime.ts", "runtime.js"].includes(name)) return "facade";
  const first = name.split("/")[0]!;
  return Object.hasOwn(allowed, first) && first !== "facade" ? first : undefined;
}

function imports(text: string, path: string): string[] {
  const result: string[] = [];
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  function visit(node: ts.Node): void {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      result.push(node.moduleSpecifier.text);
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal)) {
      result.push(node.argument.literal.text);
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)
        && node.moduleReference.expression && ts.isStringLiteral(node.moduleReference.expression)) {
      result.push(node.moduleReference.expression.text);
    } else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword
        || ts.isIdentifier(node.expression) && node.expression.text === "require") && node.arguments[0] && ts.isStringLiteralLike(node.arguments[0])) {
      result.push(node.arguments[0].text);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return result;
}

function violations(path: string, text: string): string[] {
  const from = owner(path);
  if (!from || from === "core") return [`Unassigned Harness source: ${path}`];
  const issues: string[] = [];
  for (const specifier of imports(text, path)) {
    if (!specifier.startsWith(".")) {
      if (specifier.startsWith("#")) {
        issues.push(`${from} must use explicit private entries instead of unchecked aliases`);
      } else if (specifier === "@dreamweaver_ai/agent" || specifier.startsWith("@dreamweaver_ai/agent/")) {
        issues.push(`${from} must not import its public package facade`);
      } else if ((specifier === "@dreamweaver/core" || specifier.startsWith("@dreamweaver/core/")) && from !== "execution") {
        issues.push(`${from} must not import Core`);
      } else if ((from === "contract" || from === "persistence") && !isBuiltin(specifier)) {
        issues.push(`${from} only uses its private modules and Node infrastructure`);
      }
      continue;
    }
    const target = resolve(dirname(path), specifier);
    const to = owner(target);
    if (!to) issues.push(`${from} imports outside formal Harness/Core sources: ${specifier}`);
    else if (from === to) continue;
    else if (!allowed[from]!.includes(to)) issues.push(`Forbidden dependency ${from} -> ${to}: ${specifier}`);
    else if (to !== "core" && ![resolve(sourceRoot, to, "index.js"), resolve(sourceRoot, to, "index.ts")].includes(target)) {
      issues.push(`${from} must use the ${to} private entry: ${specifier}`);
    }
  }
  return issues;
}

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const path = resolve(directory, entry.name);
    return entry.isDirectory() ? sourceFiles(path) : entry.name.endsWith(".ts") ? [path] : [];
  });
}

test("formal sources follow the D01 module dependency boundaries", () => {
  const issues = sourceFiles(sourceRoot).flatMap(path => violations(path, readFileSync(path, "utf8")));
  assert.deepEqual(issues, []);
});

test("negative controls reject cycles, facade bypasses, Core leaks and prototype dependencies", () => {
  const cases = [
    ["message/index.ts", "import '../execution/index.js'"],
    ["contract/types.ts", "export * from '../persistence/index.js'"],
    ["capacity/index.ts", "import '../../../core/src/run-core.js'"],
    ["execution/index.ts", "import '../index.js'"],
    ["message/index.ts", "import '../../../test/v1/src/coordinator.js'"],
    ["execution/index.ts", "import '../persistence/sqlite.js'"],
    ["execution/index.ts", "import '../persistence/private/index.js'"],
    ["message/index.ts", "void import('../execution/index.js')"],
    ["message/index.ts", "void import(`../execution/index.js`)"],
    ["message/index.ts", "type Engine = import('../execution/index.js').Engine"],
    ["message/index.ts", "import '#execution'"],
    ["capacity/index.ts", "import '@dreamweaver/core'"],
  ] as const;
  for (const [file, text] of cases) assert.ok(violations(resolve(sourceRoot, file), text).length > 0, file);
});

test("private entries allow assembly and the Execution-only Core seam", () => {
  assert.deepEqual(violations(resolve(sourceRoot, "persistence/sqlite.ts"), "import '../contract/index.js'"), []);
  assert.deepEqual(violations(resolve(sourceRoot, "execution/index.ts"), "import '../message/index.js'; import '../../../core/src/transitions.js'"), []);
  assert.deepEqual(violations(resolve(sourceRoot, "bootstrap.ts"), "import './execution/index.js'"), []);
  assert.deepEqual(violations(resolve(sourceRoot, "runtime.ts"), "export { startCoordinator } from './bootstrap.js'; export { StaticAuthentication } from './message/index.js'"), []);
});

test("public facade selects named exports instead of exposing module barrels", () => {
  const path = resolve(sourceRoot, "index.ts");
  const source = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true);
  for (const statement of source.statements) {
    if (!ts.isExportDeclaration(statement)) continue;
    assert.ok(statement.exportClause && ts.isNamedExports(statement.exportClause), "Public exports must stay explicit");
    assert.ok(statement.moduleSpecifier && ts.isStringLiteral(statement.moduleSpecifier));
    assert.ok(["./contract/index.js", "./bootstrap.js"].includes(statement.moduleSpecifier.text), "Runtime modules stay private");
  }
});

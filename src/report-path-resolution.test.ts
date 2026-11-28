import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, lstatSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("node:child_process", () => ({
  spawn: vi.fn(),
}));

vi.mock("node:fs", () => ({
  existsSync: vi.fn(),
  lstatSync: vi.fn(),
}));

import {
  handleCommentTool,
  handleConfigureTool,
  handleOutputTool,
  handleUploadTool,
} from "./index.js";

const createMockChild = (
  stdout = "",
  stderr = "",
  exitCode = 0,
  delayMs = 1,
) => {
  const mockChild = new EventEmitter() as ReturnType<typeof spawn>;
  // @ts-expect-error mocked stream
  mockChild.stdout = new EventEmitter();
  // @ts-expect-error mocked stream
  mockChild.stderr = new EventEmitter();
  mockChild.kill = vi.fn();

  setTimeout(() => {
    if (stdout) {
      // @ts-expect-error mocked stream emit
      mockChild.stdout.emit("data", Buffer.from(stdout));
    }
    if (stderr) {
      // @ts-expect-error mocked stream emit
      mockChild.stderr.emit("data", Buffer.from(stderr));
    }
    mockChild.emit("close", exitCode);
  }, delayMs);

  return mockChild;
};

describe("report path auto-detection", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(spawn).mockReturnValue(createMockChild("ok"));
    vi.mocked(existsSync).mockReturnValue(false);
    vi.mocked(lstatSync).mockReturnValue({
      isSymbolicLink: () => false,
    } as ReturnType<typeof lstatSync>);
  });

  it("uses explicit path without checking auto-detection candidates", async () => {
    const result = await handleOutputTool({
      workingDirectory: "/tmp/work",
      path: "custom-report.json",
      format: "json",
    });

    expect(result.isError).toBe(false);
    expect(spawn).toHaveBeenCalledTimes(1);

    const [, args] = vi.mocked(spawn).mock.calls[0];
    expect(args).toEqual([
      "output",
      "--path",
      "custom-report.json",
      "--format",
      "json",
    ]);
  });

  it("prefers infracost-diff.json when multiple root report files exist", async () => {
    const cwd = "/tmp/work";
    vi.mocked(existsSync).mockImplementation((candidate) => {
      const candidatePath = String(candidate);
      return (
        candidatePath === path.resolve(cwd, "infracost-diff.json") ||
        candidatePath === path.resolve(cwd, "infracost-base.json")
      );
    });

    const result = await handleOutputTool({
      workingDirectory: cwd,
      format: "table",
    });

    expect(result.isError).toBe(false);
    expect(spawn).toHaveBeenCalledTimes(1);
    const [, args] = vi.mocked(spawn).mock.calls[0];
    expect(args).toContain("infracost-diff.json");
    expect(args).not.toContain("infracost-base.json");
  });

  it("supports .infracost report files when root files are missing", async () => {
    const cwd = "/tmp/work";
    vi.mocked(existsSync).mockImplementation((candidate) => {
      return String(candidate) === path.resolve(cwd, ".infracost/infracost-base.json");
    });

    const result = await handleUploadTool({
      workingDirectory: cwd,
    });

    expect(result.isError).toBe(false);
    expect(spawn).toHaveBeenCalledTimes(1);
    const [, args] = vi.mocked(spawn).mock.calls[0];
    expect(args).toContain(".infracost/infracost-base.json");
  });

  it("ignores symlink report candidates during auto-detection", async () => {
    const cwd = "/tmp/work";
    vi.mocked(existsSync).mockImplementation((candidate) => {
      return String(candidate) === path.resolve(cwd, "infracost-diff.json");
    });
    vi.mocked(lstatSync).mockReturnValue({
      isSymbolicLink: () => true,
    } as ReturnType<typeof lstatSync>);

    const result = await handleUploadTool({
      workingDirectory: cwd,
    });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain(
      "Error: no Infracost JSON report found for infracost_upload.",
    );
    expect(spawn).not.toHaveBeenCalled();
  });

  it("returns a clear missing-report error when no candidates are found", async () => {
    const result = await handleCommentTool({
      workingDirectory: "/tmp/work",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0].type).toBe("text");
    expect(result.content[0].text).toContain(
      "Error: no Infracost JSON report found for infracost_comment.",
    );
    expect(result.content[0].text).toContain("extraArgs");
    expect(spawn).not.toHaveBeenCalled();
  });

  it("defaults comment platform to github when auto-detecting a report", async () => {
    const cwd = "/tmp/work";
    vi.mocked(existsSync).mockImplementation((candidate) => {
      return String(candidate) === path.resolve(cwd, "infracost-diff.json");
    });

    const result = await handleCommentTool({
      workingDirectory: cwd,
      repo: "org/repo",
      pullRequest: "20",
      dryRun: true,
    });

    expect(result.isError).toBe(false);
    expect(spawn).toHaveBeenCalledTimes(1);

    const [, args] = vi.mocked(spawn).mock.calls[0];
    expect(args.slice(0, 4)).toEqual([
      "comment",
      "github",
      "--path",
      "infracost-diff.json",
    ]);
    expect(args).toContain("--repo");
    expect(args).toContain("org/repo");
    expect(args).toContain("--pull-request");
    expect(args).toContain("20");
    expect(args).toContain("--dry-run");
  });

  it("uses environment token for comments and keeps response free of token values", async () => {
    const cwd = "/tmp/work";
    vi.mocked(existsSync).mockImplementation((candidate) => {
      return String(candidate) === path.resolve(cwd, "infracost-diff.json");
    });

    const result = await handleCommentTool({
      workingDirectory: cwd,
      token: "super-secret-token",
    });

    expect(result.isError).toBe(false);
    expect(spawn).toHaveBeenCalledTimes(1);

    const [, args, options] = vi.mocked(spawn).mock.calls[0];
    expect(args).not.toContain("--token");
    expect(options?.env?.GITHUB_TOKEN).toBe("super-secret-token");
    expect(result.content[0].text).not.toContain("super-secret-token");
  });

  it("redacts inline sensitive token arguments in command display", async () => {
    const cwd = "/tmp/work";
    vi.mocked(existsSync).mockImplementation((candidate) => {
      return String(candidate) === path.resolve(cwd, "infracost-diff.json");
    });

    const result = await handleCommentTool({
      workingDirectory: cwd,
      extraArgs: ["--token=super-secret-token"],
    });

    expect(result.isError).toBe(false);
    expect(result.content[0].text).toContain("--token=<redacted>");
    expect(result.content[0].text).not.toContain("super-secret-token");
  });

  it("enforces dry-run even when conflicting extra args are provided", async () => {
    const cwd = "/tmp/work";
    vi.mocked(existsSync).mockImplementation((candidate) => {
      return String(candidate) === path.resolve(cwd, "infracost-diff.json");
    });

    const result = await handleCommentTool({
      workingDirectory: cwd,
      dryRun: true,
      extraArgs: ["--dry-run=false", "--format", "json"],
    });

    expect(result.isError).toBe(false);
    const [, args] = vi.mocked(spawn).mock.calls[0];
    expect(args).toContain("--dry-run");
    expect(args).not.toContain("--dry-run=false");
    expect(args).toContain("--format");
    expect(args).toContain("json");
  });

  it("blocks configure api_key set values to avoid CLI argument leaks", async () => {
    const result = await handleConfigureTool({
      workingDirectory: "/tmp/work",
      set: "api_key=ico-secret",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("setting api_key via 'set' is blocked");
    expect(spawn).not.toHaveBeenCalled();
  });

  it("blocks configure api_key set values passed through extraArgs", async () => {
    const result = await handleConfigureTool({
      workingDirectory: "/tmp/work",
      extraArgs: ["set", "api_key", "ico-secret"],
    });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("setting api_key via extraArgs is blocked");
    expect(spawn).not.toHaveBeenCalled();
  });
});

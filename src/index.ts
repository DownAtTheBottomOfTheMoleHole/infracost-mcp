#!/usr/bin/env node
import { spawn } from "node:child_process";
import { existsSync, lstatSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import {
  type ToolArgs,
  generateUsageFile,
  generateUsageGuidance,
  readBool,
  readNumber,
  readString,
  readStringArray,
  resolveInfracostCommand,
} from "./utils.js";

const DEFAULT_TIMEOUT_SECONDS = 300;

type ProcessResult = {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
};

const MAX_CAPTURED_OUTPUT_CHARS = 120_000;
const OUTPUT_TRUNCATION_MARKER = "\n\n... output truncated ...\n\n";
const SENSITIVE_FLAG_NAMES = new Set(["--token", "--api-key"]);
const DRY_RUN_FLAG_PATTERN = /^--(?:no-)?dry-run(?:=.*)?$/i;

function isApiKeyName(value: string): boolean {
  return value.trim().toLowerCase() === "api_key";
}

function includesApiKeySettingValue(arg: string): boolean {
  const match = arg.match(/^\s*api_key\s*=(.*)$/i);
  return match ? match[1].trim().length > 0 : false;
}

function redactedSensitiveFlagValue(arg: string): string | undefined {
  for (const sensitiveFlagName of SENSITIVE_FLAG_NAMES) {
    const prefix = `${sensitiveFlagName}=`;
    if (arg.startsWith(prefix)) {
      return `${sensitiveFlagName}=<redacted>`;
    }
  }

  return undefined;
}

function appendBoundedOutput(existing: string, chunk: string, maxChars: number): string {
  if (maxChars <= 0 || existing.length >= maxChars) {
    return existing;
  }

  const remaining = maxChars - existing.length;
  if (chunk.length <= remaining) {
    return existing + chunk;
  }

  if (remaining <= OUTPUT_TRUNCATION_MARKER.length) {
    return existing + chunk.slice(0, remaining);
  }

  const safeChunkLength = remaining - OUTPUT_TRUNCATION_MARKER.length;
  return existing + chunk.slice(0, safeChunkLength) + OUTPUT_TRUNCATION_MARKER;
}

function redactCommandArgs(commandArgs: string[]): string[] {
  const redactedArgs = [...commandArgs];

  for (let index = 0; index < redactedArgs.length; index += 1) {
    const arg = redactedArgs[index];
    const redactedSensitiveFlag = redactedSensitiveFlagValue(arg);
    if (redactedSensitiveFlag) {
      redactedArgs[index] = redactedSensitiveFlag;
      continue;
    }

    if (SENSITIVE_FLAG_NAMES.has(arg) && index + 1 < redactedArgs.length) {
      redactedArgs[index + 1] = "<redacted>";
      index += 1;
      continue;
    }

    if (arg === "set" && index + 1 < redactedArgs.length) {
      const setArg = redactedArgs[index + 1];
      if (includesApiKeySettingValue(setArg)) {
        redactedArgs[index + 1] = "api_key=<redacted>";
      } else if (isApiKeyName(setArg) && index + 2 < redactedArgs.length) {
        redactedArgs[index + 2] = "<redacted>";
        index += 2;
      }
    }
  }

  return redactedArgs;
}

function buildCommandDisplay(command: string, commandArgs: string[]): string {
  return `${command} ${redactCommandArgs(commandArgs).join(" ")}`;
}

function setPlatformTokenEnv(
  env: NodeJS.ProcessEnv,
  platform: string,
  token: string,
): void {
  const normalizedPlatform = platform.toLowerCase();
  switch (normalizedPlatform) {
    case "github":
      env.GITHUB_TOKEN = token;
      break;
    case "gitlab":
      env.GITLAB_TOKEN = token;
      break;
    case "bitbucket":
      env.BITBUCKET_TOKEN = token;
      break;
    case "azure_repos":
      env.AZURE_DEVOPS_TOKEN = token;
      env.AZURE_REPOS_TOKEN = token;
      break;
    default:
      env.GITHUB_TOKEN = token;
      env.GITLAB_TOKEN = token;
      env.BITBUCKET_TOKEN = token;
      env.AZURE_DEVOPS_TOKEN = token;
      env.AZURE_REPOS_TOKEN = token;
      break;
  }
}

function terminateProcessTree(child: ReturnType<typeof spawn>) {
  if (process.platform === "win32") {
    if (child.pid) {
      const killer = spawn(
        "taskkill",
        ["/PID", String(child.pid), "/T", "/F"],
        { stdio: "ignore" },
      );
      killer.on("error", () => {
        child.kill("SIGKILL");
      });
    } else {
      child.kill("SIGKILL");
    }
    return;
  }

  if (child.pid) {
    try {
      process.kill(-child.pid, "SIGTERM");
    } catch {
      child.kill("SIGTERM");
    }
    return;
  }

  child.kill("SIGTERM");
}

const server = new Server(
  {
    name: "infracost-mcp-server",
    version: "1.0.2",
  },
  {
    capabilities: {
      tools: {},
    },
  },
);

async function runCommand(
  command: string,
  commandArgs: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutSeconds: number,
): Promise<ProcessResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, commandArgs, {
      cwd,
      env,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    let forcedResolveTimeout: NodeJS.Timeout | undefined;

    const timeout = setTimeout(() => {
      timedOut = true;
      terminateProcessTree(child);
      forcedResolveTimeout = setTimeout(() => {
        if (settled) {
          return;
        }

        settled = true;
        resolve({
          exitCode: 1,
          stdout,
          stderr,
          timedOut: true,
        });
      }, 5000);
    }, timeoutSeconds * 1000);

    child.stdout.on("data", (chunk: Buffer | string) => {
      stdout = appendBoundedOutput(
        stdout,
        chunk.toString(),
        MAX_CAPTURED_OUTPUT_CHARS,
      );
    });

    child.stderr.on("data", (chunk: Buffer | string) => {
      stderr = appendBoundedOutput(
        stderr,
        chunk.toString(),
        MAX_CAPTURED_OUTPUT_CHARS,
      );
    });

    child.on("error", (error) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timeout);
      if (forcedResolveTimeout) {
        clearTimeout(forcedResolveTimeout);
      }
      reject(error);
    });

    child.on("close", (code) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timeout);
      if (forcedResolveTimeout) {
        clearTimeout(forcedResolveTimeout);
      }
      resolve({
        exitCode: code ?? 1,
        stdout,
        stderr,
        timedOut,
      });
    });
  });
}

export const AUTO_REPORT_PATH_CANDIDATES = [
  "infracost-diff.json",
  "infracost-base.json",
  "infracost.json",
  ".infracost/infracost-diff.json",
  ".infracost/infracost-base.json",
  ".infracost/infracost.json",
];

export function resolveReportPath(
  args: ToolArgs,
  workingDirectory: string,
): string | undefined {
  const explicitPath = readString(args, "path");
  if (explicitPath) {
    return explicitPath;
  }

  for (const candidate of AUTO_REPORT_PATH_CANDIDATES) {
    const absoluteCandidatePath = path.resolve(workingDirectory, candidate);
    if (!existsSync(absoluteCandidatePath)) {
      continue;
    }

    try {
      if (lstatSync(absoluteCandidatePath).isSymbolicLink()) {
        continue;
      }
    } catch {
      continue;
    }

    return candidate;
  }

  return undefined;
}

export function missingReportPathError(toolName: string) {
  return {
    content: [
      {
        type: "text",
        text:
          `Error: no Infracost JSON report found for ${toolName}. ` +
          "Pass 'path', or run infracost_breakdown/infracost_diff with extraArgs ['--format', 'json', '--out-file', '<file>'] first.",
      },
    ],
    isError: true,
  };
}

async function handleBreakdownTool(args: ToolArgs) {
  const infracostCmd = resolveInfracostCommand();
  const workingDirectory = path.resolve(
    readString(args, "workingDirectory") ?? process.cwd(),
  );

  const commandArgs: string[] = ["breakdown"];

  // Path to IaC files
  const pathArg = readString(args, "path");
  if (pathArg) {
    commandArgs.push("--path", pathArg);
  }

  // Config file
  const configFile = readString(args, "configFile");
  if (configFile) {
    commandArgs.push("--config-file", configFile);
  }

  // Usage file for accurate costs
  const usageFile = readString(args, "usageFile");
  if (usageFile) {
    commandArgs.push("--usage-file", usageFile);
  }

  // Output format
  const format = readString(args, "format") ?? "table";
  commandArgs.push("--format", format);

  // Fields to show
  const fields = readStringArray(args, "fields");
  if (fields.length > 0) {
    commandArgs.push("--fields", fields.join(","));
  }

  // Show SKUs
  if (readBool(args, "showSkus")) {
    commandArgs.push("--show-skus");
  }

  // Sync usage file
  if (readBool(args, "syncUsageFile")) {
    commandArgs.push("--sync-usage-file");
  }

  // Compare to baseline
  const compareTo = readString(args, "compareTo");
  if (compareTo) {
    commandArgs.push("--compare-to", compareTo);
  }

  // Terraform workspace
  const terraformWorkspace = readString(args, "terraformWorkspace");
  if (terraformWorkspace) {
    commandArgs.push("--terraform-workspace", terraformWorkspace);
  }

  // Terraform plan flags
  const terraformPlanFlags = readString(args, "terraformPlanFlags");
  if (terraformPlanFlags) {
    commandArgs.push("--terraform-plan-flags", terraformPlanFlags);
  }

  // Extra args
  const extraArgs = readStringArray(args, "extraArgs");
  if (extraArgs.length > 0) {
    commandArgs.push(...extraArgs);
  }

  const env: NodeJS.ProcessEnv = { ...process.env };

  // Set API key if provided
  const apiKey = readString(args, "apiKey");
  if (apiKey) {
    env.INFRACOST_API_KEY = apiKey;
  }

  const timeoutSeconds = Math.max(
    1,
    readNumber(args, "timeoutSeconds", DEFAULT_TIMEOUT_SECONDS),
  );

  const result = await runCommand(
    infracostCmd,
    commandArgs,
    workingDirectory,
    env,
    timeoutSeconds,
  );

  const responseText = [
    `Command: ${buildCommandDisplay(infracostCmd, commandArgs)}`,
    `Working directory: ${workingDirectory}`,
    `Exit code: ${result.exitCode}`,
    result.timedOut ? `Timed out after ${timeoutSeconds} seconds.` : "",
    "",
    "STDOUT:",
    result.stdout || "(empty)",
    "",
    "STDERR:",
    result.stderr || "(empty)",
  ]
    .filter((line) => line.length > 0)
    .join("\n");

  return {
    content: [{ type: "text", text: responseText }],
    isError: result.exitCode !== 0 || result.timedOut,
  };
}

async function handleDiffTool(args: ToolArgs) {
  const infracostCmd = resolveInfracostCommand();
  const workingDirectory = path.resolve(
    readString(args, "workingDirectory") ?? process.cwd(),
  );

  const commandArgs: string[] = ["diff"];

  // Path to IaC files
  const pathArg = readString(args, "path");
  if (pathArg) {
    commandArgs.push("--path", pathArg);
  }

  // Config file
  const configFile = readString(args, "configFile");
  if (configFile) {
    commandArgs.push("--config-file", configFile);
  }

  // Usage file
  const usageFile = readString(args, "usageFile");
  if (usageFile) {
    commandArgs.push("--usage-file", usageFile);
  }

  // Output format
  const format = readString(args, "format") ?? "table";
  commandArgs.push("--format", format);

  // Compare to baseline
  const compareTo = readString(args, "compareTo");
  if (compareTo) {
    commandArgs.push("--compare-to", compareTo);
  }

  // Show SKUs
  if (readBool(args, "showSkus")) {
    commandArgs.push("--show-skus");
  }

  // Sync usage file
  if (readBool(args, "syncUsageFile")) {
    commandArgs.push("--sync-usage-file");
  }

  // Terraform workspace
  const terraformWorkspace = readString(args, "terraformWorkspace");
  if (terraformWorkspace) {
    commandArgs.push("--terraform-workspace", terraformWorkspace);
  }

  // Terraform plan flags
  const terraformPlanFlags = readString(args, "terraformPlanFlags");
  if (terraformPlanFlags) {
    commandArgs.push("--terraform-plan-flags", terraformPlanFlags);
  }

  // Extra args
  const extraArgs = readStringArray(args, "extraArgs");
  if (extraArgs.length > 0) {
    commandArgs.push(...extraArgs);
  }

  const env: NodeJS.ProcessEnv = { ...process.env };

  const apiKey = readString(args, "apiKey");
  if (apiKey) {
    env.INFRACOST_API_KEY = apiKey;
  }

  const timeoutSeconds = Math.max(
    1,
    readNumber(args, "timeoutSeconds", DEFAULT_TIMEOUT_SECONDS),
  );

  const result = await runCommand(
    infracostCmd,
    commandArgs,
    workingDirectory,
    env,
    timeoutSeconds,
  );

  const responseText = [
    `Command: ${buildCommandDisplay(infracostCmd, commandArgs)}`,
    `Working directory: ${workingDirectory}`,
    `Exit code: ${result.exitCode}`,
    result.timedOut ? `Timed out after ${timeoutSeconds} seconds.` : "",
    "",
    "STDOUT:",
    result.stdout || "(empty)",
    "",
    "STDERR:",
    result.stderr || "(empty)",
  ]
    .filter((line) => line.length > 0)
    .join("\n");

  return {
    content: [{ type: "text", text: responseText }],
    isError: result.exitCode !== 0 || result.timedOut,
  };
}

export async function handleOutputTool(args: ToolArgs) {
  const infracostCmd = resolveInfracostCommand();
  const workingDirectory = path.resolve(
    readString(args, "workingDirectory") ?? process.cwd(),
  );

  const commandArgs: string[] = ["output"];

  // Path to Infracost JSON file (auto-detected when omitted)
  const pathArg = resolveReportPath(args, workingDirectory);
  if (!pathArg) {
    return missingReportPathError("infracost_output");
  }
  commandArgs.push("--path", pathArg);

  // Output format
  const format = readString(args, "format") ?? "table";
  commandArgs.push("--format", format);

  // Fields to show
  const fields = readStringArray(args, "fields");
  if (fields.length > 0) {
    commandArgs.push("--fields", fields.join(","));
  }

  // Show SKUs
  if (readBool(args, "showSkus")) {
    commandArgs.push("--show-skus");
  }

  // Extra args
  const extraArgs = readStringArray(args, "extraArgs");
  if (extraArgs.length > 0) {
    commandArgs.push(...extraArgs);
  }

  const env: NodeJS.ProcessEnv = { ...process.env };

  const apiKey = readString(args, "apiKey");
  if (apiKey) {
    env.INFRACOST_API_KEY = apiKey;
  }

  const timeoutSeconds = Math.max(
    1,
    readNumber(args, "timeoutSeconds", DEFAULT_TIMEOUT_SECONDS),
  );

  const result = await runCommand(
    infracostCmd,
    commandArgs,
    workingDirectory,
    env,
    timeoutSeconds,
  );

  const responseText = [
    `Command: ${buildCommandDisplay(infracostCmd, commandArgs)}`,
    `Working directory: ${workingDirectory}`,
    `Exit code: ${result.exitCode}`,
    result.timedOut ? `Timed out after ${timeoutSeconds} seconds.` : "",
    "",
    "STDOUT:",
    result.stdout || "(empty)",
    "",
    "STDERR:",
    result.stderr || "(empty)",
  ]
    .filter((line) => line.length > 0)
    .join("\n");

  return {
    content: [{ type: "text", text: responseText }],
    isError: result.exitCode !== 0 || result.timedOut,
  };
}

export async function handleCommentTool(args: ToolArgs) {
  const infracostCmd = resolveInfracostCommand();
  const workingDirectory = path.resolve(
    readString(args, "workingDirectory") ?? process.cwd(),
  );

  const commandArgs: string[] = ["comment"];
  const env: NodeJS.ProcessEnv = { ...process.env };

  // Platform defaults to GitHub for shorter prompts.
  const platform = readString(args, "platform") ?? "github";
  commandArgs.push(platform);

  // Path to Infracost JSON file (auto-detected when omitted)
  const pathArg = resolveReportPath(args, workingDirectory);
  if (!pathArg) {
    return missingReportPathError("infracost_comment");
  }
  commandArgs.push("--path", pathArg);

  // Repository URL
  const repo = readString(args, "repo");
  if (repo) {
    commandArgs.push("--repo", repo);
  }

  // Pull request number
  const pullRequest = readString(args, "pullRequest");
  if (pullRequest) {
    commandArgs.push("--pull-request", pullRequest);
  }

  // Commit SHA
  const commit = readString(args, "commit");
  if (commit) {
    commandArgs.push("--commit", commit);
  }

  // GitHub/GitLab token
  const token = readString(args, "token");
  if (token) {
    setPlatformTokenEnv(env, platform, token);
  }

  // Tag
  const tag = readString(args, "tag");
  if (tag) {
    commandArgs.push("--tag", tag);
  }

  // Behavior (update, new, delete-and-new)
  const behavior = readString(args, "behavior");
  if (behavior) {
    commandArgs.push("--behavior", behavior);
  }

  // Dry run
  const dryRun = readBool(args, "dryRun");

  // Extra args
  const extraArgs = readStringArray(args, "extraArgs");
  if (extraArgs.length > 0) {
    const safeExtraArgs = dryRun
      ? extraArgs.filter((arg) => !DRY_RUN_FLAG_PATTERN.test(arg))
      : extraArgs;
    commandArgs.push(...safeExtraArgs);
  }

  if (dryRun) {
    commandArgs.push("--dry-run");
  }

  const apiKey = readString(args, "apiKey");
  if (apiKey) {
    env.INFRACOST_API_KEY = apiKey;
  }

  const timeoutSeconds = Math.max(
    1,
    readNumber(args, "timeoutSeconds", DEFAULT_TIMEOUT_SECONDS),
  );

  const result = await runCommand(
    infracostCmd,
    commandArgs,
    workingDirectory,
    env,
    timeoutSeconds,
  );

  const responseText = [
    `Command: ${buildCommandDisplay(infracostCmd, commandArgs)}`,
    `Working directory: ${workingDirectory}`,
    `Exit code: ${result.exitCode}`,
    result.timedOut ? `Timed out after ${timeoutSeconds} seconds.` : "",
    "",
    "STDOUT:",
    result.stdout || "(empty)",
    "",
    "STDERR:",
    result.stderr || "(empty)",
  ]
    .filter((line) => line.length > 0)
    .join("\n");

  return {
    content: [{ type: "text", text: responseText }],
    isError: result.exitCode !== 0 || result.timedOut,
  };
}

export async function handleUploadTool(args: ToolArgs) {
  const infracostCmd = resolveInfracostCommand();
  const workingDirectory = path.resolve(
    readString(args, "workingDirectory") ?? process.cwd(),
  );

  const commandArgs: string[] = ["upload"];

  // Path to Infracost JSON file (auto-detected when omitted)
  const pathArg = resolveReportPath(args, workingDirectory);
  if (!pathArg) {
    return missingReportPathError("infracost_upload");
  }
  commandArgs.push("--path", pathArg);

  // Extra args
  const extraArgs = readStringArray(args, "extraArgs");
  if (extraArgs.length > 0) {
    commandArgs.push(...extraArgs);
  }

  const env: NodeJS.ProcessEnv = { ...process.env };

  const apiKey = readString(args, "apiKey");
  if (apiKey) {
    env.INFRACOST_API_KEY = apiKey;
  }

  const timeoutSeconds = Math.max(
    1,
    readNumber(args, "timeoutSeconds", DEFAULT_TIMEOUT_SECONDS),
  );

  const result = await runCommand(
    infracostCmd,
    commandArgs,
    workingDirectory,
    env,
    timeoutSeconds,
  );

  const responseText = [
    `Command: ${buildCommandDisplay(infracostCmd, commandArgs)}`,
    `Working directory: ${workingDirectory}`,
    `Exit code: ${result.exitCode}`,
    result.timedOut ? `Timed out after ${timeoutSeconds} seconds.` : "",
    "",
    "STDOUT:",
    result.stdout || "(empty)",
    "",
    "STDERR:",
    result.stderr || "(empty)",
  ]
    .filter((line) => line.length > 0)
    .join("\n");

  return {
    content: [{ type: "text", text: responseText }],
    isError: result.exitCode !== 0 || result.timedOut,
  };
}

export async function handleConfigureTool(args: ToolArgs) {
  const infracostCmd = resolveInfracostCommand();
  const workingDirectory = path.resolve(
    readString(args, "workingDirectory") ?? process.cwd(),
  );

  const commandArgs: string[] = ["configure"];

  // Set specific configuration key
  const set = readString(args, "set");
  if (set) {
    if (includesApiKeySettingValue(set)) {
      return {
        content: [
          {
            type: "text",
            text:
              "Error: setting api_key via 'set' is blocked to avoid exposing secrets in process arguments. " +
              "Use the tool's apiKey input or INFRACOST_API_KEY environment variable instead.",
          },
        ],
        isError: true,
      };
    }
    commandArgs.push("set", set);
  }

  // Get specific configuration key
  const get = readString(args, "get");
  if (get) {
    commandArgs.push("get", get);
  }

  // Extra args
  const extraArgs = readStringArray(args, "extraArgs");
  if (extraArgs.length > 0) {
    for (let index = 0; index < extraArgs.length; index += 1) {
      if (extraArgs[index] !== "set" || index + 1 >= extraArgs.length) {
        continue;
      }

      if (includesApiKeySettingValue(extraArgs[index + 1])) {
        return {
          content: [
            {
              type: "text",
              text:
                "Error: setting api_key via extraArgs is blocked to avoid exposing secrets in process arguments. " +
                "Use the tool's apiKey input or INFRACOST_API_KEY environment variable instead.",
            },
          ],
          isError: true,
        };
      }

      if (isApiKeyName(extraArgs[index + 1]) && index + 2 < extraArgs.length) {
        return {
          content: [
            {
              type: "text",
              text:
                "Error: setting api_key via extraArgs is blocked to avoid exposing secrets in process arguments. " +
                "Use the tool's apiKey input or INFRACOST_API_KEY environment variable instead.",
            },
          ],
          isError: true,
        };
      }
    }

    commandArgs.push(...extraArgs);
  }

  const env: NodeJS.ProcessEnv = { ...process.env };

  const apiKey = readString(args, "apiKey");
  if (apiKey) {
    env.INFRACOST_API_KEY = apiKey;
  }

  const timeoutSeconds = Math.max(
    1,
    readNumber(args, "timeoutSeconds", DEFAULT_TIMEOUT_SECONDS),
  );

  const result = await runCommand(
    infracostCmd,
    commandArgs,
    workingDirectory,
    env,
    timeoutSeconds,
  );

  const responseText = [
    `Command: ${buildCommandDisplay(infracostCmd, commandArgs)}`,
    `Working directory: ${workingDirectory}`,
    `Exit code: ${result.exitCode}`,
    result.timedOut ? `Timed out after ${timeoutSeconds} seconds.` : "",
    "",
    "STDOUT:",
    result.stdout || "(empty)",
    "",
    "STDERR:",
    result.stderr || "(empty)",
  ]
    .filter((line) => line.length > 0)
    .join("\n");

  return {
    content: [{ type: "text", text: responseText }],
    isError: result.exitCode !== 0 || result.timedOut,
  };
}

async function handleAuthTool(args: ToolArgs) {
  const infracostCmd = resolveInfracostCommand();
  const workingDirectory = path.resolve(
    readString(args, "workingDirectory") ?? process.cwd(),
  );

  const commandArgs: string[] = ["auth", "login"];

  // Extra args
  const extraArgs = readStringArray(args, "extraArgs");
  if (extraArgs.length > 0) {
    commandArgs.push(...extraArgs);
  }

  const env: NodeJS.ProcessEnv = { ...process.env };

  const apiKey = readString(args, "apiKey");
  if (apiKey) {
    env.INFRACOST_API_KEY = apiKey;
  }

  const timeoutSeconds = Math.max(
    1,
    readNumber(args, "timeoutSeconds", DEFAULT_TIMEOUT_SECONDS),
  );

  const result = await runCommand(
    infracostCmd,
    commandArgs,
    workingDirectory,
    env,
    timeoutSeconds,
  );

  const responseText = [
    `Command: ${buildCommandDisplay(infracostCmd, commandArgs)}`,
    `Working directory: ${workingDirectory}`,
    `Exit code: ${result.exitCode}`,
    result.timedOut ? `Timed out after ${timeoutSeconds} seconds.` : "",
    "",
    "STDOUT:",
    result.stdout || "(empty)",
    "",
    "STDERR:",
    result.stderr || "(empty)",
  ]
    .filter((line) => line.length > 0)
    .join("\n");

  return {
    content: [{ type: "text", text: responseText }],
    isError: result.exitCode !== 0 || result.timedOut,
  };
}

async function handleGenerateUsageTool(args: ToolArgs) {
  // Get resource types (required)
  const resourceTypes = readStringArray(args, "resourceTypes");
  if (resourceTypes.length === 0) {
    return {
      content: [
        {
          type: "text",
          text: "Error: 'resourceTypes' parameter is required for infracost_generate_usage",
        },
      ],
      isError: true,
    };
  }

  // Get optional output file path
  const outputFilePath = readString(args, "outputFilePath");

  // Generate the usage file
  const usageData = generateUsageFile(resourceTypes);
  const usageJson = JSON.stringify(usageData, null, 2);

  // Generate guidance
  const guidance = generateUsageGuidance(resourceTypes, outputFilePath);

  // Include format preference
  const includeGuidance = readBool(args, "includeGuidance", true);
  const onlyJson = readBool(args, "onlyJson", false);

  let responseText: string;
  if (onlyJson) {
    responseText = usageJson;
  } else if (includeGuidance) {
    responseText = [
      "Raw JSON for usage file:",
      "```json",
      usageJson,
      "```",
      "",
      guidance,
    ].join("\n");
  } else {
    responseText = usageJson;
  }

  return {
    content: [{ type: "text", text: responseText }],
    isError: false,
  };
}

server.setRequestHandler(ListToolsRequestSchema, async () => {
  return {
    tools: [
      {
        name: "infracost_breakdown",
        description:
          "Generate cost breakdown for Infrastructure as Code (Terraform, CloudFormation, etc.). Shows cost estimates for cloud resources.",
        inputSchema: {
          type: "object",
          properties: {
            workingDirectory: {
              type: "string",
              description: "Directory where the command is executed. Defaults to current directory.",
            },
            path: {
              type: "string",
              description: "Path to the Terraform/IaC directory or plan JSON file.",
            },
            configFile: {
              type: "string",
              description: "Path to Infracost config file.",
            },
            usageFile: {
              type: "string",
              description: "Path to Infracost usage file for resource usage estimates.",
            },
            format: {
              type: "string",
              description: "Output format: table, json, html, diff, github-comment, gitlab-comment, azure-repos-comment, slack-message, etc.",
              default: "table",
            },
            fields: {
              type: "array",
              description: "Fields to include in output (all, price, monthlyQuantity, unit, hourlyCost, monthlyCost).",
              items: { type: "string" },
            },
            showSkus: {
              type: "boolean",
              description: "Show SKU details in the output.",
              default: false,
            },
            syncUsageFile: {
              type: "boolean",
              description: "Sync usage file with missing resources.",
              default: false,
            },
            compareTo: {
              type: "string",
              description: "Path to baseline Infracost JSON for comparison.",
            },
            terraformWorkspace: {
              type: "string",
              description: "Terraform workspace to use.",
            },
            terraformPlanFlags: {
              type: "string",
              description: "Flags to pass to 'terraform plan'.",
            },
            apiKey: {
              type: "string",
              description: "Infracost API key (can also use INFRACOST_API_KEY env var).",
            },
            timeoutSeconds: {
              type: "number",
              description: "Command timeout in seconds.",
              default: DEFAULT_TIMEOUT_SECONDS,
            },
            extraArgs: {
              type: "array",
              description: "Additional CLI arguments.",
              items: { type: "string" },
            },
          },
          additionalProperties: false,
        },
      },
      {
        name: "infracost_diff",
        description:
          "Show cost diff between current IaC and planned changes. Useful for pull request reviews to understand cost impact.",
        inputSchema: {
          type: "object",
          properties: {
            workingDirectory: {
              type: "string",
              description: "Directory where the command is executed. Defaults to current directory.",
            },
            path: {
              type: "string",
              description: "Path to the Terraform/IaC directory or plan JSON file.",
            },
            configFile: {
              type: "string",
              description: "Path to Infracost config file.",
            },
            usageFile: {
              type: "string",
              description: "Path to Infracost usage file.",
            },
            format: {
              type: "string",
              description: "Output format: table, json, html, diff, github-comment, etc.",
              default: "table",
            },
            compareTo: {
              type: "string",
              description: "Path to baseline Infracost JSON for comparison.",
            },
            showSkus: {
              type: "boolean",
              description: "Show SKU details.",
              default: false,
            },
            syncUsageFile: {
              type: "boolean",
              description: "Sync usage file with missing resources.",
              default: false,
            },
            terraformWorkspace: {
              type: "string",
              description: "Terraform workspace to use.",
            },
            terraformPlanFlags: {
              type: "string",
              description: "Flags to pass to 'terraform plan'.",
            },
            apiKey: {
              type: "string",
              description: "Infracost API key.",
            },
            timeoutSeconds: {
              type: "number",
              description: "Command timeout in seconds.",
              default: DEFAULT_TIMEOUT_SECONDS,
            },
            extraArgs: {
              type: "array",
              description: "Additional CLI arguments.",
              items: { type: "string" },
            },
          },
          additionalProperties: false,
        },
      },
      {
        name: "infracost_output",
        description:
          "Format Infracost JSON output to different formats (table, html, github-comment, etc.).",
        inputSchema: {
          type: "object",
          properties: {
            workingDirectory: {
              type: "string",
              description: "Directory where the command is executed.",
            },
            path: {
              type: "string",
              description:
                "Path to Infracost JSON file. Optional; auto-detected from common filenames when omitted.",
            },
            format: {
              type: "string",
              description: "Output format: table, json, html, diff, github-comment, etc.",
              default: "table",
            },
            fields: {
              type: "array",
              description: "Fields to include in output.",
              items: { type: "string" },
            },
            showSkus: {
              type: "boolean",
              description: "Show SKU details.",
              default: false,
            },
            apiKey: {
              type: "string",
              description: "Infracost API key.",
            },
            timeoutSeconds: {
              type: "number",
              description: "Command timeout in seconds.",
              default: DEFAULT_TIMEOUT_SECONDS,
            },
            extraArgs: {
              type: "array",
              description: "Additional CLI arguments.",
              items: { type: "string" },
            },
          },
          additionalProperties: false,
        },
      },
      {
        name: "infracost_comment",
        description:
          "Post cost estimate comments to pull requests on GitHub, GitLab, Azure Repos, or Bitbucket.",
        inputSchema: {
          type: "object",
          properties: {
            workingDirectory: {
              type: "string",
              description: "Directory where the command is executed.",
            },
            platform: {
              type: "string",
              description: "Platform: github, gitlab, azure-repos, or bitbucket.",
              default: "github",
            },
            path: {
              type: "string",
              description:
                "Path to Infracost JSON file. Optional; auto-detected from common filenames when omitted.",
            },
            repo: {
              type: "string",
              description: "Repository in format owner/repo.",
            },
            pullRequest: {
              type: "string",
              description: "Pull request number.",
            },
            commit: {
              type: "string",
              description: "Commit SHA.",
            },
            token: {
              type: "string",
              description: "GitHub/GitLab/Azure DevOps/Bitbucket token.",
            },
            tag: {
              type: "string",
              description: "Customize comment tag to support multiple scenarios.",
            },
            behavior: {
              type: "string",
              description: "Behavior: update (default), new, or delete-and-new.",
            },
            dryRun: {
              type: "boolean",
              description: "Dry run mode - generate comment without posting.",
              default: false,
            },
            apiKey: {
              type: "string",
              description: "Infracost API key.",
            },
            timeoutSeconds: {
              type: "number",
              description: "Command timeout in seconds.",
              default: DEFAULT_TIMEOUT_SECONDS,
            },
            extraArgs: {
              type: "array",
              description: "Additional CLI arguments.",
              items: { type: "string" },
            },
          },
          additionalProperties: false,
        },
      },
      {
        name: "infracost_upload",
        description:
          "Upload Infracost JSON output to Infracost Cloud for centralized cost visibility and reporting.",
        inputSchema: {
          type: "object",
          properties: {
            workingDirectory: {
              type: "string",
              description: "Directory where the command is executed.",
            },
            path: {
              type: "string",
              description:
                "Path to Infracost JSON file to upload. Optional; auto-detected from common filenames when omitted.",
            },
            apiKey: {
              type: "string",
              description: "Infracost API key.",
            },
            timeoutSeconds: {
              type: "number",
              description: "Command timeout in seconds.",
              default: DEFAULT_TIMEOUT_SECONDS,
            },
            extraArgs: {
              type: "array",
              description: "Additional CLI arguments.",
              items: { type: "string" },
            },
          },
          additionalProperties: false,
        },
      },
      {
        name: "infracost_configure",
        description:
          "Get or set Infracost configuration options (API key, currency, etc.).",
        inputSchema: {
          type: "object",
          properties: {
            workingDirectory: {
              type: "string",
              description: "Directory where the command is executed.",
            },
            set: {
              type: "string",
              description:
                "Set configuration key-value (e.g., 'currency=EUR'). Setting api_key via this input is blocked for security.",
            },
            get: {
              type: "string",
              description: "Get configuration value for a key (e.g., 'api_key', 'currency').",
            },
            apiKey: {
              type: "string",
              description: "Infracost API key.",
            },
            timeoutSeconds: {
              type: "number",
              description: "Command timeout in seconds.",
              default: DEFAULT_TIMEOUT_SECONDS,
            },
            extraArgs: {
              type: "array",
              description: "Additional CLI arguments.",
              items: { type: "string" },
            },
          },
          additionalProperties: false,
        },
      },
      {
        name: "infracost_auth",
        description:
          "Authenticate with Infracost Cloud. Opens browser for login flow.",
        inputSchema: {
          type: "object",
          properties: {
            workingDirectory: {
              type: "string",
              description: "Directory where the command is executed.",
            },
            apiKey: {
              type: "string",
              description: "Infracost API key (alternative to browser login).",
            },
            timeoutSeconds: {
              type: "number",
              description: "Command timeout in seconds.",
              default: DEFAULT_TIMEOUT_SECONDS,
            },
            extraArgs: {
              type: "array",
              description: "Additional CLI arguments.",
              items: { type: "string" },
            },
          },
          additionalProperties: false,
        },
      },
      {
        name: "infracost_generate_usage",
        description:
          "Generate Infracost usage file with sensible defaults for specified resource types. Complements infracost_configure by providing pre-filled templates.",
        inputSchema: {
          type: "object",
          properties: {
            resourceTypes: {
              type: "array",
              description:
                "Resource types to include in usage file (e.g., [\"aws_lambda_function\", \"aws_s3_bucket\"]). Required.",
              items: { type: "string" },
            },
            outputFilePath: {
              type: "string",
              description: "Optional path where the usage file should be saved (for guidance only).",
            },
            includeGuidance: {
              type: "boolean",
              description:
                "Include formatted guidance on how to use the generated file. Default: true.",
              default: true,
            },
            onlyJson: {
              type: "boolean",
              description: "Return only the raw JSON (no guidance). Overrides includeGuidance. Default: false.",
              default: false,
            },
          },
          required: ["resourceTypes"],
          additionalProperties: false,
        },
      },
    ],
  };
});

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const args = (request.params.arguments ?? {}) as ToolArgs;

  if (request.params.name === "infracost_breakdown") {
    return handleBreakdownTool(args);
  }

  if (request.params.name === "infracost_diff") {
    return handleDiffTool(args);
  }

  if (request.params.name === "infracost_output") {
    return handleOutputTool(args);
  }

  if (request.params.name === "infracost_comment") {
    return handleCommentTool(args);
  }

  if (request.params.name === "infracost_upload") {
    return handleUploadTool(args);
  }

  if (request.params.name === "infracost_configure") {
    return handleConfigureTool(args);
  }

  if (request.params.name === "infracost_auth") {
    return handleAuthTool(args);
  }

  if (request.params.name === "infracost_generate_usage") {
    return handleGenerateUsageTool(args);
  }

  return {
    content: [
      {
        type: "text",
        text: `Unknown tool: ${request.params.name}`,
      },
    ],
    isError: true,
  };
});

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

const isMainModule =
  typeof process.argv[1] === "string" &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isMainModule) {
  main().catch((error) => {
    console.error("Fatal MCP server error:", error);
    process.exit(1);
  });
}

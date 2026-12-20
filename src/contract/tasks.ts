import { randomUUID } from "node:crypto";
import { contractError, missing } from "./errors.js";
export type AsyncTask = {
  id: string;
  workspaceId: string;
  status: "queued" | "running" | "succeeded" | "failed";
  expiresAt?: number;
  result?: unknown;
  error?: {
    code: string;
    message: string;
  };
};
const transitions: Record<AsyncTask["status"], AsyncTask["status"][]> = {
  queued: ["running"],
  running: ["succeeded", "failed"],
  succeeded: [],
  failed: [],
};
export class TaskStore {
  readonly tasks = new Map<string, AsyncTask>();
  transition(task: AsyncTask, status: AsyncTask["status"]) {
    if (!transitions[task.status].includes(status))
      throw new Error(`Invalid task transition ${task.status} to ${status}`);
    task.status = status;
    if (status === "succeeded" || status === "failed") task.expiresAt = Date.now() + 3600000;
  }
  private sweep() {
    for (const [id, task] of this.tasks)
      if (task.expiresAt !== undefined && task.expiresAt <= Date.now()) this.tasks.delete(id);
  }
  start(workspaceId: string, run: () => Promise<unknown>) {
    this.sweep();
    const task: AsyncTask = { id: randomUUID(), workspaceId, status: "queued" };
    this.tasks.set(task.id, task);
    setImmediate(async () => {
      this.transition(task, "running");
      try {
        task.result = await run();
        this.transition(task, "succeeded");
      } catch (error) {
        const e = contractError(error);
        task.error = {
          code: e?.code ?? "validation_error",
          message: e?.message ?? "AFFiNE task failed. Inspect the server logs.",
        };
        this.transition(task, "failed");
      }
    });
    return { task_id: task.id, status: task.status, poll_after_seconds: 1 };
  }
  get(id: string, workspaceId: string) {
    this.sweep();
    const task = this.tasks.get(id);
    if (!task || task.workspaceId !== workspaceId) return missing("Async task not found.");
    return {
      task_id: task.id,
      status: task.status,
      ...(task.result === undefined ? {} : { result: task.result }),
      ...(task.error ? { error: task.error } : {}),
      poll_after_seconds: ["succeeded", "failed"].includes(task.status) ? 0 : 1,
    };
  }
}

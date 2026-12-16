import { mkdirSync, readFileSync, writeFileSync, renameSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { validatePlan, type PlanStep } from './planner';

type State = 'draft' | 'approved' | 'in_progress' | 'completed' | 'cancelled';
type Step = Omit<PlanStep, 'status'> & { status: 'pending' | 'completed' };
export type Task = {
  id: string; goal: string; status: State; steps: Step[];
  version: number; createdAt: string; updatedAt: string;
  executionEnabled: false; completionSource: 'manual';
};
export class TaskError extends Error {
  constructor(public readonly statusCode: number, message: string) { super(message); }
}
const MAX_TASKS = 100;
const MAX_BYTES = 4 * 1024 * 1024;
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class TaskStore {
  constructor(private readonly file: string) {}
  list(): Task[] {
    let raw: Buffer;
    try { raw = readFileSync(this.file); }
    catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return []; throw e; }
    if (raw.length > MAX_BYTES) throw new Error('Task storage exceeds limit');
    const items: unknown = JSON.parse(raw.toString('utf8'));
    if (!Array.isArray(items) || items.length > MAX_TASKS) throw new Error('Invalid task storage');
    const ids = new Set<string>();
    return items.map((item): Task => {
      if (!item || typeof item !== 'object' || !ID.test(item.id ?? '') || ids.has(item.id) || !['draft','approved','in_progress','completed','cancelled'].includes(item.status) ||
        typeof item.goal !== 'string' || !Number.isSafeInteger(item.version) || item.version < 1 ||
        typeof item.createdAt !== 'string' || !Number.isFinite(Date.parse(item.createdAt)) ||
        typeof item.updatedAt !== 'string' || !Number.isFinite(Date.parse(item.updatedAt)) ||
        item.executionEnabled !== false || item.completionSource !== 'manual') throw new Error('Invalid stored task');
      ids.add(item.id);
      const plan = validatePlan(item, item.goal);
      const steps: Step[] = plan.steps.map((s,i) => {
        const status = item.steps[i].status;
        if (item.steps[i].id !== s.id || !['pending','completed'].includes(status)) throw new Error('Invalid stored step');
        return {...s, status};
      });
      const done = steps.filter(s => s.status === 'completed').length;
      if ((item.status === 'completed' && done !== steps.length) ||
          (['draft','approved'].includes(item.status) && done !== 0) ||
          (item.status === 'in_progress' && done === steps.length) ||
          steps.some((s,i) => s.status === 'completed' && steps.slice(0,i).some(p => p.status === 'pending'))) throw new Error('Invalid task progress');
      return {id:item.id, goal:plan.goal, status:item.status, steps, version:item.version, createdAt:item.createdAt, updatedAt:item.updatedAt, executionEnabled:false, completionSource:'manual'};
    });
  }
  private save(tasks: Task[]) {
    const json = JSON.stringify(tasks);
    if (Buffer.byteLength(json) > MAX_BYTES) throw new TaskError(409, 'Task storage full');
    mkdirSync(dirname(this.file), {recursive:true, mode:0o700});
    const temp = this.file + '.' + randomUUID() + '.tmp';
    try { writeFileSync(temp,json,{encoding:'utf8',mode:0o600,flag:'wx'}); renameSync(temp,this.file); }
    finally { rmSync(temp,{force:true}); }
  }
  create(value: unknown): Task {
    if (!value || typeof value !== 'object' || !('goal' in value) || typeof value.goal !== 'string') throw new TaskError(400,'Invalid plan');
    let plan;
    try { plan = validatePlan(value, value.goal); }
    catch { throw new TaskError(400,'Invalid plan'); }
    const tasks = this.list();
    if (tasks.length >= MAX_TASKS) throw new TaskError(409,'Task limit reached');
    const now = new Date().toISOString();
    const task: Task = { id:randomUUID(), goal:plan.goal, status:'draft', steps:plan.steps, version:1, createdAt:now, updatedAt:now, executionEnabled:false, completionSource:'manual' };
    this.save([...tasks,task]);
    return task;
  }
  get(id: string): Task {
    const task = this.list().find(t => t.id === id);
    if (!task) throw new TaskError(404,'Task not found');
    return task;
  }
  transition(id: string, input: unknown): Task {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TaskError(400,'Invalid transition');
    const { action, expectedVersion, stepId } = input as Record<string,unknown>;
    if (!Number.isSafeInteger(expectedVersion) || typeof action !== 'string' || !['approve','start','complete-step','cancel'].includes(action)) throw new TaskError(400,'Invalid transition');
    const tasks = this.list();
    const task = tasks.find(t => t.id === id);
    if (!task) throw new TaskError(404,'Task not found');
    if (task.version !== expectedVersion) throw new TaskError(409,'Task version changed; reload task');
    if (action === 'approve' && task.status === 'draft') task.status = 'approved';
    else if (action === 'start' && task.status === 'approved') task.status = 'in_progress';
    else if (action === 'cancel' && ['draft','approved','in_progress'].includes(task.status)) task.status = 'cancelled';
    else if (action === 'complete-step' && task.status === 'in_progress') {
      const next = task.steps.find(s => s.status === 'pending');
      if (!next || next.id !== stepId) throw new TaskError(409,'Complete the next pending step in order');
      next.status = 'completed';
      if (task.steps.every(s => s.status === 'completed')) task.status = 'completed';
    } else throw new TaskError(409,'Transition not permitted');
    task.version++;
    task.updatedAt = new Date().toISOString();
    this.save(tasks);
    return task;
  }
  remove(id: string, expectedVersion: number) {
    const tasks = this.list();
    const task = tasks.find(t => t.id === id);
    if (!task) throw new TaskError(404,'Task not found');
    if (task.version !== expectedVersion || !['completed','cancelled'].includes(task.status)) throw new TaskError(409,'Only current completed or cancelled tasks can be removed');
    this.save(tasks.filter(t => t.id !== id));
  }
}

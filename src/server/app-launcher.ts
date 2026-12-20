import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { win32 } from 'node:path';
import { existsSync } from 'node:fs';

export const applications = [
  { id: 'notepad', label: 'Notepad', description: 'Open a blank Windows Notepad window.' },
  { id: 'calculator', label: 'Calculator', description: 'Open Windows Calculator.' }
] as const;
type AppId = typeof applications[number]['id'];
const names: Record<AppId, string> = {notepad:'notepad.exe',calculator:'calc.exe'};
type Launch = (id: AppId) => Promise<void>;
type Ticket = {id:string; appId:AppId; expiresAt:number};
type Entry = {appId:AppId; status:'requested'|'failed'; timestamp:string};

export function launchWindowsApp(id: AppId): Promise<void> {
  if (process.platform !== 'win32' || !Object.hasOwn(names,id)) return Promise.reject(new Error('Unavailable'));
  const root = process.env.SystemRoot || '';
  if (!/^[A-Za-z]:\\[^\\]+$/.test(root)) return Promise.reject(new Error('Invalid Windows root'));
  const executable = win32.join(root,'System32',names[id]);
  if (!existsSync(executable)) return Promise.reject(new Error('Application not found'));
  return new Promise((resolve,reject) => {
    const child = spawn(executable, [], {shell:false, detached:true, stdio:'ignore', cwd:win32.join(root,'System32')});
    child.once('error',reject);
    child.once('spawn',()=>{child.unref();resolve();});
  });
}

export class AppLauncher {
  private ticket: Ticket | undefined;
  private recent: number[] = [];
  private audit: Entry[] = [];
  private running = false;
  constructor(public readonly enabled:boolean, private readonly launch:Launch = launchWindowsApp, private readonly clock:()=>number = Date.now) {}
  status() {return {enabled:this.enabled, applications, recent:[...this.audit]};}
  prepare(appId:unknown) {
    if (!this.enabled || !applications.some(a=>a.id===appId)) return null;
    const app = applications.find(a=>a.id===appId)!;
    const ticket = {id:randomUUID(),appId:app.id,expiresAt:this.clock()+30000};
    this.ticket=ticket;
    return {ticketId:ticket.id,appId:app.id,label:app.label,expiresAt:new Date(ticket.expiresAt).toISOString()};
  }
  cancel(ticketId:unknown) {
    if (typeof ticketId !== 'string' || !this.ticket || this.ticket.id !== ticketId) return false;
    this.ticket=undefined;return true;
  }
  async confirm(ticketId:unknown, approved:unknown) {
    if (!this.enabled || approved!==true || typeof ticketId!=='string' || this.ticket?.id!==ticketId) return {status:'denied' as const};
    const ticket=this.ticket;this.ticket=undefined;
    if (ticket.expiresAt<=this.clock()) return {status:'denied' as const};
    this.recent=this.recent.filter(t=>this.clock()-t<60000);
    if (this.running || this.recent.length>=3) return {status:'busy' as const};
    this.recent.push(this.clock());this.running=true;
    let status:Entry['status']='failed';
    try {await this.launch(ticket.appId);status='requested';}
    catch {status='failed';}
    finally {this.running=false;this.audit=[{appId:ticket.appId,status,timestamp:new Date(this.clock()).toISOString()},...this.audit].slice(0,20);}
    return {status,appId:ticket.appId};
  }
}

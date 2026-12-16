import os from 'node:os';

export const capabilities = [
  {id:'system.resources',label:'System resources',description:'Read CPU core count, memory availability and system uptime.',available:true,access:'read-only'},
  {id:'system.platform',label:'Operating system',description:'Read operating system and architecture information.',available:true,access:'read-only'},
  {id:'system.clock',label:'Local clock',description:'Read the local date and time.',available:true,access:'read-only'},
  {id:'apps.launch',label:'Application launching',description:'Reserved for a future explicitly authorized local launcher.',available:false,access:'disabled'},
  {id:'files.manage',label:'File management',description:'Reserved for future scoped file operations.',available:false,access:'disabled'}
] as const;

export function readCapability(id: string): Record<string,unknown> | null {
  switch (id) {
    case 'system.resources': {
      const total = os.totalmem();
      const free = os.freemem();
      return {cpuCores:os.cpus().length,totalMemoryGiB:Number((total/1024**3).toFixed(2)),freeMemoryGiB:Number((free/1024**3).toFixed(2)),memoryUsedPercent:total>0?Number(((total-free)/total*100).toFixed(1)):null,uptimeSeconds:Math.floor(os.uptime())};
    }
    case 'system.platform': return {platform:os.platform(),architecture:os.arch(),release:os.release()};
    case 'system.clock': return {localTime:new Date().toLocaleString(),isoTime:new Date().toISOString(),timeZone:Intl.DateTimeFormat().resolvedOptions().timeZone};
    default: return null;
  }
}

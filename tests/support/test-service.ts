import { AnimeService } from '../../server/service.js';

const services: AnimeService[] = [];

export async function openTestService(options: Parameters<typeof AnimeService.open>[0]) {
  const service = await AnimeService.open(options);
  services.push(service);
  return service;
}

// Release SQLite and WAL handles before removing a test's temporary directory.
export async function closeTestServices() {
  for (const service of services.splice(0)) {
    try { await service.drain(); } finally { service.close(); }
  }
}

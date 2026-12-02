export const studioTools = [
  { path: '/content', name: 'Content', description: 'Browse, preview, and download your artifacts and uploads.' },
  { path: '/images', name: 'Images', description: 'Generate or edit images with FLUX.3 Image.' },
  { path: '/recast', name: 'Recast', description: 'Replace a character or object in an existing clip.' },
  { path: '/video-edit', name: 'Video Edit', description: 'Add, remove, or change details in an existing clip.' },
] as const;

export type ToolPath = (typeof studioTools)[number]['path'];

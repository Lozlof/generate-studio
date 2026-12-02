export const studioTools = [
  { path: '/recast', name: 'Recast', description: 'Replace a character or object in an existing clip.' },
  { path: '/images', name: 'Images', description: 'Generate or edit images with FLUX.3 Image.' },
] as const;

export type ToolPath = (typeof studioTools)[number]['path'];

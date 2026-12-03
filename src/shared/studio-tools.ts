export const studioTools = [
  { path: '/content', name: 'Content', description: 'Browse, preview, and download your artifacts, uploads, and downloads.' },
  { path: '/images', name: 'Images', description: 'Generate or edit images with FLUX.3 Image.' },
  { path: '/recast', name: 'Recast', description: 'Replace a character or object in an existing clip.' },
  { path: '/video-edit', name: 'Video Edit', description: 'Add, remove, or change details in an existing clip.' },
  { path: '/downloader', name: 'Downloader', description: 'Save a video from a link as an MP4.' },
  { path: '/trim', name: 'Trim', description: 'Cut a clip to the part you need.' },
] as const;

export type ToolPath = (typeof studioTools)[number]['path'];

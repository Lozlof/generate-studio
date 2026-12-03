export const contentKinds = ['artifacts', 'uploads', 'downloads'] as const;
export type ContentKind = typeof contentKinds[number];

export type ContentItem = {
  id: string;
  kind: ContentKind;
  name: string;
  contentType: string;
  createdAt: string;
  status: 'ready' | 'deleting';
  url: string;
  downloadUrl: string;
};

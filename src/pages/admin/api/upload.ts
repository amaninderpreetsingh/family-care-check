// Stores a file from /admin/uploads: PUT ?source=&name=&sha256= with the file as the body. The
// middleware checks Access. Another site can't send a PUT without our permission (CORS).
import type { APIRoute } from 'astro';
import { saveUpload } from '../../../lib/admin/uploads';

export const PUT: APIRoute = async ({ request }) => {
  const error = await saveUpload(request);
  return error ? Response.json({ error }, { status: 400 }) : Response.json({});
};

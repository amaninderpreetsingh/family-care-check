import type { APIRoute } from 'astro';
import { receive, reportSchema, saveReport } from '../../lib/reports/store';

/** "Report an error" on a record item, and "Report this review". */
export const POST: APIRoute = ({ request }) => receive(request, 'reports', reportSchema, saveReport);

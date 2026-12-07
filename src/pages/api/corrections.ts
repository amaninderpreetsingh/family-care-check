import type { APIRoute } from 'astro';
import { correctionSchema, receive, saveCorrection } from '../../lib/reports/store';

/** "Request a correction" on a facility page. */
export const POST: APIRoute = ({ request }) => receive(request, 'corrections', correctionSchema, saveCorrection);

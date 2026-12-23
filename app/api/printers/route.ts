import { apiErrorResponse, requireUser, ApiError } from "@/lib/http";
import {
  getPrinterDashboard,
  printerAction,
  updatePrinter,
} from "@/lib/printers";
export const dynamic = "force-dynamic";
export async function GET() {
  try {
    const { user } = await requireUser();
    return Response.json(await getPrinterDashboard(user.id), {
      headers: { "Cache-Control": "private, no-store" },
    });
  } catch (error) {
    return apiErrorResponse(error);
  }
}
export async function POST(request: Request) {
  try {
    const { user } = await requireUser();
    const parsed = printerAction.safeParse(
      await request.json().catch(() => null),
    );
    if (!parsed.success) throw new ApiError("Invalid printer operation.", 400);
    return Response.json(await updatePrinter(user.id, parsed.data), {
      headers: { "Cache-Control": "private, no-store" },
    });
  } catch (error) {
    return apiErrorResponse(error);
  }
}

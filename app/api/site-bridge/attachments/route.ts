import { receiveFile } from "@/lib/site-upload";
export function POST(request: Request) {
  return receiveFile(request, false);
}

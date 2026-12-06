import { notFound } from "next/navigation";

import { AlbumEditor } from "@/components/admin/album-editor";
import { getAlbum } from "@/lib/admin-cms";
import { isRecordId } from "@/lib/admin-dashboard";
import { requireAdminPage } from "@/lib/auth";

export default async function AdminAlbum({ params }: { params: Promise<{ id: string }> }) {
  await requireAdminPage();
  const { id } = await params;
  if (!isRecordId(id)) notFound();

  const album = await getAlbum(id);
  if (!album) notFound();

  return <AlbumEditor key={album.id} album={album} />;
}

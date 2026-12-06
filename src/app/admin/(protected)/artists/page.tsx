import { TaxonomyEditor } from "@/components/admin/taxonomy-editor";
import { listArtists } from "@/lib/admin-cms";
import { requireAdminPage } from "@/lib/auth";

export default async function AdminArtists() {
  await requireAdminPage();
  const artists = await listArtists();
  return <TaxonomyEditor kind="artist" items={artists} />;
}

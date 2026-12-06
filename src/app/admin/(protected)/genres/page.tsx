import { TaxonomyEditor } from "@/components/admin/taxonomy-editor";
import { listGenres } from "@/lib/admin-cms";
import { requireAdminPage } from "@/lib/auth";

export default async function AdminGenres() {
  await requireAdminPage();
  const genres = await listGenres();
  return <TaxonomyEditor kind="genre" items={genres} />;
}

import { Routes, Route } from 'react-router'
import { TemplateGalleryPage } from './TemplateGalleryPage'
import { TemplateDetailPage } from './TemplateDetailPage'

export function TemplatesPage() {
  return (
    <Routes>
      <Route index element={<TemplateGalleryPage />} />
      <Route path=":id" element={<TemplateDetailPage />} />
    </Routes>
  )
}

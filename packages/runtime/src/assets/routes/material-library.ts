import type { FastifyInstance } from 'fastify';
import { AssetCatalogPage, AssetCatalogQuery, CreateMaterialPackInput, MaterialGallery, MaterialLibraryMutation, MaterialLibraryPage, MaterialLibraryQuery, MaterialPack, MaterialPackPage, SetMaterialAssetsInput, SetLibraryDeletedInput } from '@acp/contract';
import { coerce, parseBody } from '../../api/validation.ts';
import { responseContract } from '../../api/response-validation.ts';
import type { MaterialLibraryService } from '../material-library.ts';

export function registerMaterialLibraryRoutes(app: FastifyInstance, service: MaterialLibraryService): void {
  app.get('/material-library/catalog', async req => responseContract(AssetCatalogPage, service.catalog(coerce(AssetCatalogQuery, req.query as Record<string, unknown>))));
  app.get('/material-library', async (req, reply) => {
    reply.header('vary', [reply.getHeader('vary'), 'x-acp-material-metadata'].filter(Boolean).join(', '));
    return responseContract(MaterialLibraryPage, service.list(coerce(MaterialLibraryQuery, req.query as Record<string, unknown>), req.headers['x-acp-material-metadata'] !== 'text-only'));
  });
  app.get('/material-library/packs', async req => responseContract(MaterialPackPage, service.packs(coerce(MaterialLibraryQuery, req.query as Record<string, unknown>))));
  app.get('/material-library/gallery', async req => responseContract(MaterialGallery, service.gallery(coerce(MaterialLibraryQuery, req.query as Record<string, unknown>))));
  app.put('/material-library/assets', async req => responseContract(MaterialLibraryMutation, service.select(coerce(SetMaterialAssetsInput, parseBody(req.body)))));
  app.put('/material-library/trash', async req => responseContract(MaterialLibraryMutation, service.setDeleted(coerce(SetLibraryDeletedInput, parseBody(req.body)))));
  app.post('/material-library/packs', async req => responseContract(MaterialPack, service.createPack(coerce(CreateMaterialPackInput, parseBody(req.body)))));
}

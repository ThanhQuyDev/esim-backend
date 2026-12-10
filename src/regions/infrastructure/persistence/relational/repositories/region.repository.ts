import { applySafeSort } from '../../../../../utils/safe-sort';
import { planIsBillionAddonSql } from '../../../../../plans/plan-purchase-kind';
import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { RegionEntity } from '../entities/region.entity';
import { DestinationEntity } from '../../../../../destinations/infrastructure/persistence/relational/entities/destination.entity';
import { NullableType } from '../../../../../utils/types/nullable.type';
import {
  FilterRegionDto,
  SortRegionDto,
} from '../../../../dto/query-region.dto';
import { Region } from '../../../../domain/region';
import { RegionRepository } from '../../region.repository';
import { RegionMapper } from '../mappers/region.mapper';
import { IPaginationOptions } from '../../../../../utils/types/pagination-options';
import { buildProvidersTextFilter } from '../../../../../utils/providers-text-filter';
import { searchTerm } from '../../../../../utils/nfc';

@Injectable()
export class RegionsRelationalRepository implements RegionRepository {
  constructor(
    @InjectRepository(RegionEntity)
    private readonly regionsRepository: Repository<RegionEntity>,
    @InjectRepository(DestinationEntity)
    private readonly destinationsRepository: Repository<DestinationEntity>,
  ) {}

  async create(data: Region, destinationIds?: number[]): Promise<Region> {
    const persistenceModel = RegionMapper.toPersistence(data);
    const newEntity = await this.regionsRepository.save(
      this.regionsRepository.create(persistenceModel),
    );

    if (destinationIds?.length) {
      const destinations = await this.destinationsRepository.findBy({
        id: In(destinationIds),
      });
      if (destinations.length) {
        const values = destinations
          .map((d) => `(${d.id}, ${newEntity.id})`)
          .join(', ');
        await this.regionsRepository.query(
          `INSERT INTO "destination_region" ("destinationId", "regionId") VALUES ${values} ON CONFLICT DO NOTHING`,
        );
        newEntity.destinations = destinations;
      }
    }

    return RegionMapper.toDomain(newEntity);
  }

  async findManyWithPagination({
    filterOptions,
    sortOptions,
    paginationOptions,
  }: {
    filterOptions?: FilterRegionDto | null;
    sortOptions?: SortRegionDto[] | null;
    paginationOptions: IPaginationOptions;
  }): Promise<[Region[], number]> {
    const qb = this.regionsRepository
      .createQueryBuilder('region')
      .leftJoin('destination_region', 'dr', 'dr."regionId" = region.id')
      .leftJoin('destination', 'dest', 'dest.id = dr."destinationId"')
      .leftJoin(
        'plan',
        'plan',
        'plan."regionId" = region.id AND plan."isActive" = true AND plan."deletedAt" IS NULL',
      )
      .addSelect(
        // Countries only: a domestic carrier's page is not one (vande-0612 #018).
        `(SELECT COUNT(*) FROM "destination_region" dr2
           JOIN "destination" d2 ON d2.id = dr2."destinationId"
          WHERE dr2."regionId" = region.id AND d2."esimType" <> 'local')`,
        'dest_count',
      )
      .addSelect('MIN(plan."vndPrice")', 'from_price')
      .addSelect('COUNT(DISTINCT plan.id)', 'plan_count')
      // What kind of pack this region sells (vande-2011 #019): Billion sells
      // the same countries as a plain pack, an add-on pack and a top-up pack
      // under regions of the same name ("Asia 19"); the storefront adds
      // " - addon" so the two rows can be told apart.
      .addSelect(
        `CASE WHEN COUNT(plan.id) = 0 THEN NULL
              WHEN BOOL_AND(COALESCE(plan."isAddOn", false) OR ${planIsBillionAddonSql('plan')}) THEN 'addon'
              WHEN BOOL_AND(COALESCE(plan."topUp", false)) THEN 'topup'
              ELSE NULL END`,
        'pack_kind',
      )
      // Its parent's slugs and names, so a list missing the parent row (it
      // stops at 200) still links a pack's card to the parent's page
      // (vande-1411 #028).
      .addSelect(
        `(SELECT json_build_object('slug', p.slug, 'slugVi', p."slugVi", 'name', p.name, 'title', p.title, 'titleVi', p."titleVi", 'avatarUrl', p."avatarUrl", 'iconUrl', p."iconUrl",
          'childCount', (SELECT COUNT(*) FROM "region" c WHERE c."parentId" = p.id AND c."isActive" = true AND c."deletedAt" IS NULL
            AND EXISTS (SELECT 1 FROM "plan" cp WHERE cp."regionId" = c.id AND cp."isActive" = true AND cp."deletedAt" IS NULL)),
          'isActive', p."isActive",
          'hasPlans', EXISTS (SELECT 1 FROM "plan" pp WHERE pp."regionId" = p.id AND pp."isActive" = true AND pp."deletedAt" IS NULL))
          FROM "region" p WHERE p.id = region."parentId" AND p."deletedAt" IS NULL)`,
        'parent_info',
      )
      // How many active packs a parent has, so its card counts every option
      // even when some are past this page of results (vande-1411 #030).
      .addSelect(
        `(SELECT COUNT(*) FROM "region" c WHERE c."parentId" = region.id AND c."isActive" = true AND c."deletedAt" IS NULL
            AND EXISTS (SELECT 1 FROM "plan" cp WHERE cp."regionId" = c.id AND cp."isActive" = true AND cp."deletedAt" IS NULL))`,
        'child_count',
      )
      // Every pack, on or off: the badge in the CMS list.
      .addSelect(
        `(SELECT COUNT(*) FROM "region" c WHERE c."parentId" = region.id AND c."deletedAt" IS NULL)`,
        'child_total',
      );

    if (filterOptions?.isActive !== undefined) {
      qb.andWhere('region."isActive" = :isActive', {
        isActive: filterOptions.isActive,
      });
    }

    if (filterOptions?.isPopular !== undefined) {
      qb.andWhere('region."isPopular" = :isPopular', {
        isPopular: filterOptions.isPopular,
      });
    }

    if (filterOptions?.isParent !== undefined) {
      qb.andWhere('region."isParent" = :isParent', {
        isParent: filterOptions.isParent,
      });
    }

    if (filterOptions?.parentIds?.length) {
      qb.andWhere('region."parentId" IN (:...parentIds)', {
        parentIds: filterOptions.parentIds,
      });
    }

    if (filterOptions?.regionTypes?.length) {
      const typeSql: Record<string, string> = {
        parent: 'region."isParent" = true',
        child: 'region."parentId" IS NOT NULL',
        standalone: '(region."isParent" = false AND region."parentId" IS NULL)',
      };
      const picked = filterOptions.regionTypes
        .map((type) => typeSql[type])
        .filter(Boolean);
      if (picked.length) qb.andWhere(`(${picked.join(' OR ')})`);
    }

    // Travel only unless asked (vande-1411 #025).
    const esimType = filterOptions?.esimType ?? 'travel';
    if (esimType !== 'all') {
      qb.andWhere(`COALESCE(region."esimType", 'travel') = :esimType`, {
        esimType,
      });
    }

    if (filterOptions?.hasPlans) {
      qb.andWhere(
        `EXISTS (SELECT 1 FROM "plan" hp WHERE hp."regionId" = region.id AND hp."isActive" = true AND hp."deletedAt" IS NULL)`,
      );
    }

    if (filterOptions?.mobileHome) {
      qb.andWhere(
        `(region."mobileHomeRank" IS NOT NULL
          OR region."parentId" IN (
            SELECT picked.id FROM "region" picked
             WHERE picked."mobileHomeRank" IS NOT NULL
               AND picked."deletedAt" IS NULL
          ))`,
      );
    }

    if (filterOptions?.featuredTop) {
      qb.andWhere(
        `((region."parentId" IS NULL AND region."isPopular" = true)
          OR region."parentId" IN (
            SELECT featured.id FROM "region" featured
             WHERE featured."isPopular" = true
               AND featured."parentId" IS NULL
               AND featured."deletedAt" IS NULL
          ))`,
      );
    }

    const providersFilter = buildProvidersTextFilter(
      'region',
      filterOptions?.providers,
    );
    if (providersFilter) {
      qb.andWhere(providersFilter.sql, providersFilter.params);
    }

    if (filterOptions?.search) {
      // Search the localized titles as well as `name` — the storefront shows
      // `titleVi` / `title`, so "eSIM Châu Á" has to match even when the
      // record's name is still the provider's "Asia". Member destinations keep
      // matching by their own name/title, so searching a country still
      // suggests the regions that cover it.
      // Slugs only for the CMS (`searchSlug`): they all start with "esim-", so
      // the storefront's "esim" would match every region.
      // `dest` is a raw table join (not an entity alias), so its camelCase
      // columns must stay double-quoted or Postgres folds them to lowercase.
      qb.andWhere(
        `(normalize(region.name, NFC) ILIKE :search
          OR normalize(region.title, NFC) ILIKE :search
          OR normalize(region."titleVi", NFC) ILIKE :search
          OR normalize(dest.name, NFC) ILIKE :search
          OR normalize(dest.title, NFC) ILIKE :search
          OR normalize(dest."titleVi", NFC) ILIKE :search
          -- A city finds the regions of its country: "Hà Nội" → those with
          -- Vietnam (vande-0612 #022).
          OR EXISTS (SELECT 1 FROM "destination" city
                      WHERE city."parentId" = dest.id
                        AND city."deletedAt" IS NULL AND city."isActive" = true
                        AND COALESCE(city."esimType", 'travel') <> 'local'
                        AND (normalize(city.name, NFC) ILIKE :search OR normalize(city.title, NFC) ILIKE :search
                          OR normalize(city."titleVi", NFC) ILIKE :search
                          OR normalize(city."keySearch", NFC) ILIKE :search))
          ${filterOptions.searchSlug ? 'OR region.slug ILIKE :search OR region."slugVi" ILIKE :search' : ''})`,
        { search: `%${searchTerm(filterOptions.search)}%` },
      );
    }

    qb.groupBy('region.id');

    // "Số lượng gói" sorts too (vande-2011 #019), by the same count the
    // column shows; anything else only through the column whitelist.
    const byPlans = sortOptions?.find((s) => s?.orderBy === 'planCount');
    if (byPlans) {
      qb.addOrderBy(
        'COUNT(DISTINCT plan.id)',
        String(byPlans.order ?? '').toUpperCase() === 'DESC' ? 'DESC' : 'ASC',
      );
      qb.addOrderBy('region.id', 'ASC');
    }
    const otherSorts = sortOptions?.filter((s) => s?.orderBy !== 'planCount');
    if (!applySafeSort(qb, 'region', otherSorts) && !byPlans) {
      qb.orderBy('region.createdAt', 'DESC');
    }

    const countQb = qb.clone();
    const count = await countQb.getCount();

    qb.offset((paginationOptions.page - 1) * paginationOptions.limit);
    qb.limit(paginationOptions.limit);

    const rawResults = await qb.getRawAndEntities();

    const data = rawResults.entities.map((entity, index) => {
      const domain = RegionMapper.toDomain(entity);
      domain.destinationCount = parseInt(
        rawResults.raw[index]?.dest_count ?? '0',
        10,
      );
      const rawFromPrice = rawResults.raw[index]?.from_price;
      domain.fromPrice = rawFromPrice ? Number(rawFromPrice) : null;
      const parent = rawResults.raw[index]?.parent_info as
        | Region['parent']
        | string
        | null
        | undefined;
      domain.planCount = Number(rawResults.raw[index]?.plan_count ?? 0);
      domain.packKind =
        (rawResults.raw[index]?.pack_kind as 'addon' | 'topup' | null) ?? null;
      domain.childCount = Number(rawResults.raw[index]?.child_count ?? 0);
      domain.childTotal = Number(rawResults.raw[index]?.child_total ?? 0);
      domain.parent =
        typeof parent === 'string'
          ? (JSON.parse(parent) as Region['parent'])
          : (parent ?? null);
      return domain;
    });

    return [data, count];
  }

  async findById(id: Region['id']): Promise<NullableType<Region>> {
    const entity = await this.regionsRepository.findOne({
      where: { id: Number(id) },
    });
    if (!entity) return null;

    const destinations = await this.regionsRepository.query(
      `SELECT d.* FROM "destination" d
       INNER JOIN "destination_region" dr ON dr."destinationId" = d.id
       WHERE dr."regionId" = $1 AND d."deletedAt" IS NULL
         AND d."esimType" <> 'local'`,
      [id],
    );
    entity.destinations = destinations;

    return RegionMapper.toDomain(entity);
  }

  async findRenamedSlug(slug: string): Promise<string | null> {
    try {
      const rows: { slug: string }[] = await this.regionsRepository.query(
        `SELECT t.slug FROM slug_rename_2011 r
           JOIN "region" t ON t.id = r."entityId" AND t."deletedAt" IS NULL
          WHERE r.kind = 'region' AND r."oldSlug" = $1
          ORDER BY r.id DESC LIMIT 1`,
        [slug],
      );
      return rows[0]?.slug ?? null;
    } catch {
      // No rename table (a database the migration has not reached).
      return null;
    }
  }

  async findBySlug(slug: Region['slug']): Promise<NullableType<Region>> {
    const entity = await this.regionsRepository.findOne({
      where: [{ slug }, { slugVi: slug }],
    });
    if (!entity) return null;

    const destinations = await this.regionsRepository.query(
      `SELECT d.* FROM "destination" d
       INNER JOIN "destination_region" dr ON dr."destinationId" = d.id
       WHERE dr."regionId" = $1 AND d."deletedAt" IS NULL
         AND d."esimType" <> 'local'`,
      [entity.id],
    );
    entity.destinations = destinations;

    return RegionMapper.toDomain(entity);
  }

  async findByName(name: Region['name']): Promise<NullableType<Region>> {
    const entity = await this.regionsRepository.findOne({
      where: { name },
    });
    if (!entity) return null;

    const destinations = await this.regionsRepository.query(
      `SELECT d.* FROM "destination" d
       INNER JOIN "destination_region" dr ON dr."destinationId" = d.id
       WHERE dr."regionId" = $1 AND d."deletedAt" IS NULL
         AND d."esimType" <> 'local'`,
      [entity.id],
    );
    entity.destinations = destinations;

    return RegionMapper.toDomain(entity);
  }

  async findByExternalCode(
    externalCode: string,
  ): Promise<NullableType<Region>> {
    const entity = await this.regionsRepository.findOne({
      where: { externalCode },
    });
    if (!entity) return null;

    const destinations = await this.regionsRepository.query(
      `SELECT d.* FROM "destination" d
       INNER JOIN "destination_region" dr ON dr."destinationId" = d.id
       WHERE dr."regionId" = $1 AND d."deletedAt" IS NULL
         AND d."esimType" <> 'local'`,
      [entity.id],
    );
    entity.destinations = destinations;

    return RegionMapper.toDomain(entity);
  }

  /** Whether any region lists this one as its parent (vande #035). */
  async hasChildren(id: Region['id']): Promise<boolean> {
    const count = await this.regionsRepository.count({
      where: { parentId: Number(id) },
    });
    return count > 0;
  }

  async update(
    id: Region['id'],
    payload: Partial<Region>,
    destinationIds?: number[],
  ): Promise<Region> {
    const entity = await this.regionsRepository.findOne({
      where: { id: Number(id) },
    });

    if (!entity) {
      throw new Error('Region not found');
    }

    // A key left undefined means "not changing it"; spread as-is it reached
    // the mapper and was saved as null (vande #035 — the parent region, and
    // the notice, title… of an update that did not send them).
    const changes = Object.fromEntries(
      Object.entries(payload).filter(([, value]) => value !== undefined),
    ) as Partial<Region>;

    const updatedEntity = await this.regionsRepository.save(
      this.regionsRepository.create(
        RegionMapper.toPersistence({
          ...RegionMapper.toDomain(entity),
          ...changes,
        }),
      ),
    );

    if (destinationIds !== undefined) {
      // Remove existing destination associations
      await this.regionsRepository.query(
        `DELETE FROM "destination_region" WHERE "regionId" = $1`,
        [Number(id)],
      );

      // Add new destination associations
      if (destinationIds.length) {
        const destinations = await this.destinationsRepository.findBy({
          id: In(destinationIds),
        });
        if (destinations.length) {
          const values = destinations
            .map((d) => `(${d.id}, ${Number(id)})`)
            .join(', ');
          await this.regionsRepository.query(
            `INSERT INTO "destination_region" ("destinationId", "regionId") VALUES ${values} ON CONFLICT DO NOTHING`,
          );
          updatedEntity.destinations = destinations;
        }
      } else {
        updatedEntity.destinations = [];
      }
    }

    return RegionMapper.toDomain(updatedEntity);
  }

  async remove(id: Region['id']): Promise<void> {
    await this.regionsRepository.softDelete(id);
    // Its packs stand on their own again rather than point at a deleted page.
    await this.regionsRepository.update(
      { parentId: Number(id) },
      { parentId: null },
    );
  }
}

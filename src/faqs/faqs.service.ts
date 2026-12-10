import { normalizeFaqUrls } from './faq-urls';
import {
  // common
  Injectable,
} from '@nestjs/common';
import { CreateFaqDto } from './dto/create-faq.dto';
import { UpdateFaqDto } from './dto/update-faq.dto';
import { FaqRepository } from './infrastructure/persistence/faq.repository';
import { IPaginationOptions } from '../utils/types/pagination-options';
import { Faq } from './domain/faq';
import { FilterFaqDto } from './dto/find-all-faqs.dto';

@Injectable()
export class FaqsService {
  constructor(
    // Dependencies here
    private readonly faqRepository: FaqRepository,
  ) {}

  async create(createFaqDto: CreateFaqDto) {
    // Do not remove comment below.
    // <creating-property />

    const pages = normalizeFaqUrls(createFaqDto.urls, createFaqDto.url) ?? {
      urls: [],
      url: null,
    };
    return this.faqRepository.create({
      // Do not remove comment below.
      // <creating-property-payload />
      url: pages.url,
      urls: pages.urls,

      language: createFaqDto.language,

      isActive: createFaqDto.isActive,

      sortOrder: createFaqDto.sortOrder,

      answer: createFaqDto.answer,

      question: createFaqDto.question,
    });
  }

  findAllWithPagination({
    paginationOptions,
    filterOptions,
  }: {
    paginationOptions: IPaginationOptions;
    filterOptions?: FilterFaqDto | null;
  }) {
    return this.faqRepository.findAllWithPagination({
      paginationOptions: {
        page: paginationOptions.page,
        limit: paginationOptions.limit,
      },
      filterOptions,
    });
  }

  findById(id: Faq['id']) {
    return this.faqRepository.findById(id);
  }

  findByIds(ids: Faq['id'][]) {
    return this.faqRepository.findByIds(ids);
  }

  async update(
    id: Faq['id'],

    updateFaqDto: UpdateFaqDto,
  ) {
    // Do not remove comment below.
    // <updating-property />

    // Pages change only when sent (vande-0612 #040).
    const pages = normalizeFaqUrls(updateFaqDto.urls, updateFaqDto.url);
    return this.faqRepository.update(id, {
      // Do not remove comment below.
      // <updating-property-payload />
      ...(pages ?? {}),

      language: updateFaqDto.language,

      isActive: updateFaqDto.isActive,

      sortOrder: updateFaqDto.sortOrder,

      answer: updateFaqDto.answer,

      question: updateFaqDto.question,
    });
  }

  findByUrlOrBlogId(options: {
    url?: string;
    blogId?: string;
    language?: string;
    limit?: number;
  }) {
    return this.faqRepository.findByUrlOrBlogId(options);
  }

  remove(id: Faq['id']) {
    return this.faqRepository.remove(id);
  }

  /** Turn many FAQs on or off at once (#051). */
  async bulkSetActive(
    ids: Faq['id'][],
    isActive: boolean,
  ): Promise<{ updated: number }> {
    const updated = await this.faqRepository.bulkSetActive(ids, isActive);
    return { updated };
  }

  /** Delete many FAQs at once (#051). */
  async bulkRemove(ids: Faq['id'][]): Promise<{ deleted: number }> {
    const deleted = await this.faqRepository.bulkRemove(ids);
    return { deleted };
  }
}

import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyVideoProspect } from './lead-rules.mjs';

test('находит бизнес-публикации из примеров', () => {
  assert.ok(classifyVideoProspect('Ищу партнеров для открытия фирменных пекарен. Всю продукцию будем готовить и продавать на месте.'));
  assert.ok(classifyVideoProspect('Наша новогодняя клубника в шоколаде. Заказ в директ! Успей до 31 декабря.'));
});
test('отсекает исполнителей и посторонние темы', () => {
  assert.equal(classifyVideoProspect('Я дизайнер, ищу заказы. Создаю видео для брендов.'), null);
  assert.equal(classifyVideoProspect('Ищу квартиру в аренду на месяц.'), null);
  assert.equal(classifyVideoProspect('Наш курс обучения: новая коллекция уроков.'), null);
});

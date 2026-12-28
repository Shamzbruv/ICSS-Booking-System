import { rooms, $, element } from './shared.js';

for (const room of rooms) {
  const card = element('article', '', 'room');
  card.dataset.reveal = '';
  const photo = element('img');
  photo.src = new URL(room.image, import.meta.url).href;
  photo.alt = room.alt;
  photo.width = 550;
  photo.height = 550;
  photo.loading = 'lazy';
  photo.decoding = 'async';
  const copy = element('div', '', 'room-copy');
  copy.append(element('h3', room.name), element('p', room.description));
  card.append(photo, copy);
  $('room-grid').append(card);

}

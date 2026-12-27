<script setup lang="ts">
import type { CastCredit } from '../../shared/types';
import type { Suggestion } from '../../shared/discovery';
import Icon from './Icon.vue';

defineProps<{ cast: CastCredit[] }>();
defineEmits<{ discover: [choice: Suggestion] }>();
</script>
<template>
  <ul class="cast-list">
    <li v-for="character in cast" :key="character.id">
      <span class="cast-character">
        <span class="cast-person">
          <a v-if="character.linked" :href="`#/search?character=${character.id}&name=${encodeURIComponent(character.name)}`" data-discover :title="character.originalName"
            @click.exact.prevent="$emit('discover', {kind:'character', id:character.id, label:character.name})">{{ character.name }}</a>
          <a :href="`https://bgm.tv/character/${character.id}`" :title="character.originalName" target="_blank" rel="noopener noreferrer"
            :class="{'credit-external':character.linked}" :aria-label="character.linked ? '在 Bangumi 查看角色' + character.name : undefined">
            <Icon v-if="character.linked" name="external" :size="13" /><template v-else>{{ character.name }}</template>
          </a>
        </span>
        <small>{{ character.relation }}</small>
      </span>
      <span class="cast-actors">
        <span v-for="actor in character.actors" :key="actor.id" class="cast-person">
          <button v-if="actor.linked" type="button" data-discover :title="'查看' + actor.name + '的出演作品'"
            @click="$emit('discover', {kind:'actor', id:actor.id, label:actor.label ?? actor.name})">{{ actor.label ?? actor.name }}</button>
          <a :href="`https://bgm.tv/person/${actor.id}`" :class="{ 'credit-external': actor.linked }"
            :aria-label="actor.linked ? '在 Bangumi 查看' + actor.name : undefined" target="_blank" rel="noopener noreferrer">
            <Icon v-if="actor.linked" name="external" :size="13" /><template v-else>{{ actor.name }}</template>
          </a>
        </span>
        <span v-if="!character.actors.length">CV 未知</span>
      </span>
    </li>
  </ul>
</template>

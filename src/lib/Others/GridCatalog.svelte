<script lang="ts">
    import CharacterCatalog from '../CharacterCatalog/CharacterCatalog.svelte'

    interface Props {
        endGrid?: () => void
    }

    let { endGrid = () => {} }: Props = $props()
</script>

<CharacterCatalog {endGrid} />

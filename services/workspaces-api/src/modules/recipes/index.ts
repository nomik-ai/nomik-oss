// Recipes module public surface. Construct one repo + controller per process;
// wire routes via createRecipeRoutes.
//
// Seeding the system catalog is a separate, out-of-process concern (seed.ts is
// run by the seed-recipes.ts CLI) — it is INTENTIONALLY not re-exported here so
// the server process never loads the ~900KB recipes-data.json.

export { PostgresRecipeRepository } from './PostgresRecipeRepository';
export type { RecipeRepository } from './RecipeRepository';
export { RecipesController } from './RecipesController';
export { createRecipeRoutes } from './recipeRoutes';

export type {
  RecipeRow,
  RecipeListItem,
  RecipeSetup,
  RecipeAutonomyLevel,
  RecipeListOpts,
} from './types';

export { RECIPE_SETUPS, RECIPE_AUTONOMY_LEVELS } from './types';

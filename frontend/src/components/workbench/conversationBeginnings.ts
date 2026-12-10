import { message as uiText } from "@/lib/localization";
export const beginnings = {
  text: {
    get title() { return uiText("workbench:whatWouldYouLikeToCreate"); },
    starters: [
      {
        frame: "notebook", get label() { return uiText("workbench:shapeAnIdea"); },
        get prompt() { return uiText("workbench:iHaveAnIdeaForAStoryHelpMeExplore"); },
      },
      {
        frame: "platform-dialogue", get label() { return uiText("workbench:developACharacter"); },
        get prompt() { return uiText("workbench:iWantToRefineMyStoryAndItsCharactersHelp"); },
      },
      {
        frame: "camera", get label() { return uiText("workbench:imagineAShot"); },
        get prompt() { return uiText("workbench:helpMePlanASequenceOfShotsStartingWithIts"); },
      },
    ],
  },
  image: {
    get title() { return uiText("workbench:whatPictureDoYouHaveInMind"); },
    starters: [
      {
        frame: "station", get label() { return uiText("workbench:setTheScene"); },
        get prompt() { return uiText("workbench:createASceneConceptForAnOpenAirStationAt"); },
      },
      {
        frame: "projectionist", get label() { return uiText("workbench:exploreAPortrait"); },
        get prompt() { return uiText("workbench:createAPortraitOfAYoungProjectionistAtTheEnd"); },
      },
      {
        frame: "rain", get label() { return uiText("workbench:buildAPalette"); },
        get prompt() { return uiText("workbench:exploreAnIndigoAndAmberPaletteForAQuietCity"); },
      },
    ],
  },
  audio: { get title() { return uiText("workbench:whatWouldYouLikeToHear"); }, starters: [] },
  video: {
    get title() { return uiText("workbench:whichMomentWouldYouSetInMotion"); },
    starters: [
      {
        frame: "theatre", get label() { return uiText("workbench:planACameraMove"); },
        get prompt() { return uiText("workbench:trackSlowlyThroughAnEmptyTheatrePastTheSeatsAnd"); },
      },
      {
        frame: "curtain", get label() { return uiText("workbench:choreographAGesture"); },
        get prompt() { return uiText("workbench:inAFixedMediumShotAPersonWalksToThe"); },
      },
      {
        frame: "letter", get label() { return uiText("workbench:studyShiftingLight"); },
        get prompt() { return uiText("workbench:holdOnAnUnopenedLetterOnATableSunlightFilters"); },
      },
    ],
  },
};
